# Architecture

## Guiding principle

The only globally-serialized operation is one O(1) Redis Lua script.
Everything else (API workers, persistence consumers) is stateless and scales
horizontally.

- Redis is the hot-path source of truth for the purchase decision (stock + one-per-user dedup).
- PostgreSQL is the durable source of truth for the order ledger.
- A queue (Redis Streams) decouples the two so a user never waits on a database write.

## Component overview

| Component             | Role                                                                                                        | Implemented locally as                                                                                                                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Load Balancer         | Rate-limit + round-robin across stateless workers, timeouts + next-upstream retry                           | Nginx container; `resolver` + variable `proxy_pass` re-resolves the service DNS per request. Health checking is container-level: each service's Docker `HEALTHCHECK` gates compose ordering; nginx relies on timeouts/retry |
| API Workers           | Stateless Fastify app; cookie session, Helmet, rate limiting, load shedding, `/metrics`; run the Lua script | N replicas of the `server` image                                                                                                                                                                                            |
| Redis                 | Atomic inventory counter + per-user dedup set + sale metadata + order stream                                | `redis:8.4-alpine` with AOF, single node (HA documented as conceptual)                                                                                                                                                      |
| Message Queue         | Decouple fast reservation from slow durable write; at-least-once replay                                     | Redis Streams + consumer group (native PEL / `XAUTOCLAIM`)                                                                                                                                                                  |
| Persistence Consumers | Drain the stream into Postgres with idempotent inserts; scale independently                                 | N replicas of the `consumer` image                                                                                                                                                                                          |
| PostgreSQL            | Durable order ledger + correctness backstop via UNIQUE constraints; recovery + reconciliation source        | `postgres:18-alpine`                                                                                                                                                                                                        |
| Frontend              | Status display, user-id input, Buy Now, feedback                                                            | React + Vite SPA                                                                                                                                                                                                            |
| Boot jobs             | `seed` writes sale config; `hydrate` rebuilds Redis from the Postgres ledger before workers admit traffic   | Two one-shot compose services; `server`/`consumer` depend on `hydrate` completing                                                                                                                                           |

## System diagram

```mermaid
flowchart TD
    subgraph Clients
      U["Thousands of Users<br/>(React SPA)"]
    end
    U -->|"HTTP(S)"| LB["Nginx<br/>Load Balancer"]
    LB -->|"/api/*"| W1["API Worker 1<br/>Fastify · stateless"]
    LB --> W2["API Worker 2"]
    LB --> W3["API Worker N"]
    LB -->|"/"| WEB["Static SPA bundle<br/>(web · nginx)"]

    subgraph HotPath["Hot Path — synchronous, O(1)"]
      R[("Redis<br/>stock counter · buyers set<br/>sale meta · orders stream<br/>EVALSHA atomic Lua")]
    end
    W1 -->|EVALSHA purchase.lua| R
    W2 --> R
    W3 --> R

    R -->|"XADD (same atomic script)"| S{{"Redis Stream sale:orders<br/>(same node + AOF as the counter)"}}
    S -->|"consumer group · at-least-once"| C1["Persistence Consumer 1"]
    S --> C2["Persistence Consumer M"]
    C1 -->|"INSERT ... ON CONFLICT (reservation_id) DO NOTHING"| DB[("PostgreSQL<br/>orders ledger<br/>UNIQUE(reservation_id), UNIQUE(sale_id,user_id)")]
    C2 --> DB

    DB -. "boot hydration (one-shot,<br/>before workers admit)" .-> R
    C1 -. "continuous reconcile<br/>(SCARD vs COUNT)" .-> R
    R -. "status & 'did I win' reads" .-> W1

    classDef sync fill:#e3f2fd,stroke:#1565c0;
    classDef async fill:#fff3e0,stroke:#e65100;
    class R,LB,W1,W2,W3,WEB sync;
    class S,C1,C2,DB async;
```

Three flows:

1. Synchronous purchase path: `User → Nginx → Worker → Redis Lua`, returns in low milliseconds.
2. Asynchronous persistence path: `Redis Stream → Consumer → Postgres`, eventual and replayable.
3. Recovery / reconciliation: status and "did I win" are served from Redis (status behind a ~300ms per-worker micro-cache). At boot, the one-shot hydrator rebuilds Redis from the Postgres ledger before workers admit traffic; while running, the consumer reconciles Redis against Postgres every `RECONCILE_INTERVAL_MS`, and a one-shot CLI exists for CI gating.

## Concurrency-control core

Redis executes Lua scripts atomically on a single thread. The window check,
the per-user dedup, the stock decrement, and the durable enqueue happen as one
indivisible step: no interleaving, no distributed lock, no client-side retry
loop.

`services/server/src/lua/purchase.lua`:

```lua
-- KEYS[1] = stock counter   ("sale:{id}:stock")   -- {id} is a real Redis hash tag
-- KEYS[2] = buyers set      ("sale:{id}:buyers")
-- KEYS[3] = orders stream   ("sale:{id}:orders")
-- KEYS[4] = meta hash       ("sale:{id}:meta")
-- ARGV[1] = userId   ARGV[2] = reservationId (deterministic per (saleId,userId)
--                                              → end-to-end idempotency on retry)

local meta = redis.call('HMGET', KEYS[4], 'startMs', 'endMs', 'productId')
if not meta[1] then return -4 end                            -- NOT_SEEDED (fail closed)
-- Dedup BEFORE the window check, so a winner's retry is idempotent
-- (ALREADY_PURCHASED) even if the sale has since ended.
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return 1 end  -- ALREADY_PURCHASED
local t = redis.call('TIME')                                -- Redis's own clock
local now = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)
if now < tonumber(meta[1]) then return -3 end               -- NOT_STARTED
if now > tonumber(meta[2]) then return -2 end               -- ENDED
local stock = tonumber(redis.call('GET', KEYS[1]) or '0')
if stock <= 0 then return -1 end                            -- SOLD_OUT
redis.call('DECR', KEYS[1])
redis.call('SADD', KEYS[2], ARGV[1])
redis.call('XADD', KEYS[3], '*',                            -- untrimmed: see below
  'user', ARGV[1], 'rid', ARGV[2], 'ts', now, 'product', meta[3])
return 0                                                     -- SUCCESS
```

Why it is correct:

- No overselling: the `stock <= 0` guard and the `DECR` are in the same atomic script; two concurrent calls cannot both pass the guard.
- One item per user: `SISMEMBER` + `SADD` are atomic; a user firing 100 parallel buys decrements exactly once and subsequent calls return `ALREADY_PURCHASED`.
- No lost orders: `XADD` is in the same atomic unit as the decision, closing the crash window between "stock taken" and "order enqueued."
- No clock skew: the time and the window (`startMs`/`endMs`) are read from Redis itself inside the script, so the check can't be corrupted by a skewed API replica clock or a stale cache.
- Idempotent on retry: `reservationId` is derived from `(saleId, userId)` rather than a fresh UUID, so a retried purchase carries the same id and the consumer's `ON CONFLICT (reservation_id)` dedups it end to end instead of tripping the `(sale_id, user_id)` backstop.
- Stream left untrimmed: the stream is naturally bounded (one entry per successful purchase, at most `totalStock`). Inline `MAXLEN` trimming was removed because, with the threshold equal to the item count, approximate trimming could evict an entry the consumer hadn't yet persisted. Retention is owned by the consumer / ops.

Keys are wrapped in a `{saleId}` hash tag so all four land on the same Redis
Cluster slot. The script is registered once and invoked with `EVALSHA`
(ioredis falls back to `EVAL` on first use).

## Fault tolerance

- Worker crash: workers are stateless, so Nginx routes around a dead one. Client retries are idempotent (same `userId`, at most one win).
- Crash between decision and enqueue: impossible; `XADD` runs inside the atomic script.
- Consumer crash: the consumer group keeps unacknowledged entries in its Pending Entries List. Another consumer reclaims them with `XAUTOCLAIM`, draining the entire PEL via the returned cursor, giving at-least-once delivery.
- At-least-once to effectively-once: the consumer does `INSERT ... ON CONFLICT (reservation_id) DO NOTHING`; the unique constraint makes duplicate delivery a no-op. A different reservation for an already-winning `(sale_id, user_id)` is surfaced as an anomaly rather than swallowed. True cross-system exactly-once is impossible; the idempotency key gives exactly-once effects.
- Unprocessable entries: a malformed entry, or one that fails more than `MAX_DELIVERIES` times, moves to a dead-letter stream rather than being dropped or looped forever.
- Redis unavailable: the purchase path fails closed (HTTP 503); there is no DB fallback that could oversell. Production answer: Redis replica + Sentinel/Cluster failover.
- Durability window: Redis runs AOF with `appendfsync everysec`, so a hard crash can lose up to ~1s of writes. The decrement, buyer record, and stream entry are written in one script, so they are lost together: an under-count inside Redis, never an oversell. The real seam is between the stores: a winner persisted to Postgres just before a crash that Redis then forgets would have their unit resold. Boot hydration closes it: a one-shot job (`services/consumer/src/hydrate.ts`, ordered before the workers in compose) re-adds every persisted winner and recomputes `stock = totalStock − SCARD(buyers)` in a Lua script before any traffic is admitted. Winners lost from both stores within the rewound second get their unit returned and can retry; `appendfsync always` or a replica with `WAIT` narrows that window at a latency cost.
- Reconciliation (continuous): the consumer compares Redis buyers with Postgres orders every `RECONCILE_INTERVAL_MS` (default 30s). `pending > 0` on a single check is consumer lag (info); pending that persists across consecutive checks escalates to warn; `persisted > buyers` is an error-level anomaly. The same logic runs as a one-shot CLI (`npm run -w @flashsale/consumer reconcile`), which CI runs after the k6 job and which exits non-zero on anomaly (and on unconverged pending with `RECONCILE_FAIL_ON_PENDING=true`).

## Bottleneck analysis

| Bottleneck                                | Mitigation                                                                                                                                                                                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DB row-lock on inventory                  | Decision moved to single-threaded Redis; the DB only does async inserts, never the hot decrement                                                                                                                                         |
| Synchronous DB writes on the request path | Queue + async consumers; the response never waits on Postgres                                                                                                                                                                            |
| Single Redis throughput                   | One round-trip Lua (>100k ops/s on a single node); Redis Cluster with hash-tagged keys is the scale path                                                                                                                                 |
| Worker saturation                         | Stateless, so add replicas behind Nginx; each worker also sheds load once its event-loop lag exceeds its budget (`503 BUSY`) so a saturated event loop fails fast                                                                        |
| Thundering herd at sale start             | Admission control: per-IP rate limiting bounds each client's rate, load shedding bounds a worker's concurrency; the frontend backs its poll off after the sale; `status` sits behind a per-worker ~300ms micro-cache (`STATUS_CACHE_MS`) |
| Consumer lag                              | Consumers scale independently; the stream buffers; backpressure never reaches the user                                                                                                                                                   |

## Implemented vs. conceptual

Implemented in this repo: Nginx LB, multiple Fastify workers, Redis + Lua,
Redis Streams + consumers, Postgres with unique constraints, React SPA, and
the full test suite including stress.

Implemented security and admission control: cookie-bound identity
(`POST /api/session` canonicalizes the claimed identifier and binds it to a
signed HTTP-only cookie; identity is never read from a request body again, and
session creation is rate-limited per IP), per-IP rate limiting (nginx +
Fastify), event-loop load shedding (`@fastify/under-pressure`, `503 BUSY`
before the hot path), Helmet headers + a CSP at the SPA's nginx, a CORS allowlist, a
`crypto.timingSafeEqual` admin-token check, and a token-gated admin reset that
is off by default.

> Rate-limit registration note: `@fastify/rate-limit` attaches per-route
> limits via an `onRoute` hook, which only sees routes registered after the
> plugin finishes loading. The sale routes are registered inside a child
> plugin that loads after the limiter; registering them synchronously on the
> root would silently no-op it.

Conceptual / documented only: production identity (below), Redis HA (keys are
already hash-tagged for Cluster), cloud autoscaling/ALB, a payment step with a
reservation TTL, and multi-region concerns. Each is called out so the gap is a
scoping choice, not an oversight.

## Key trade-offs

- Lua vs `WATCH`/`MULTI` vs Redlock: Lua is one round-trip with no retry loop and no lock contention. `WATCH`/`MULTI` forces client-side retries under contention; a distributed lock serializes all buyers and kills throughput.
- Redis (decision) + Postgres (ledger): instant feedback plus a durable audit trail, at the cost of eventual consistency between the two, bounded by consumer lag and repaired by reconciliation.
- Redis Streams vs a dedicated broker (Redpanda/Kafka): Streams gives the queue semantics this pipeline needs (acks, replay, dead-lettering) without another container; at larger scale the path is the log broker via outbox + relay (see "Scaling next").
- `remaining` is advisory: the Lua script is the sole authority, so a stale "1 left" that resolves to `SOLD_OUT` is expected behavior.
- Trusted-identifier session: the brief asks for an identifier input, so the take-home trusts the claim; one `POST /api/session` binds it to a signed HTTP-only cookie that purchase/secured read server-side, with a tight per-IP cap on session creation. See Production identity for the verification upgrade.
- Window governed by Redis `TIME`: read inside the Lua script, so the boundary check is immune to API-replica clock skew (relies on Redis 7+ effects replication).

## Admission control

The biggest real-world lever in a flash sale is not letting most requests
reach the inventory counter. Two layers are implemented:

1. Rate limiting (per-client rate): nginx at the edge plus `@fastify/rate-limit` (Redis-backed, shared across workers) bound how many requests a single IP may make per window; excess gets `429 RATE_LIMITED`.
2. Load shedding (per-worker pressure): `@fastify/under-pressure` sheds with `503 BUSY` in an `onRequest` hook once a worker's event-loop lag exceeds `MAX_EVENT_LOOP_DELAY_MS` (optionally heap via `MAX_HEAP_USED_BYTES`), before auth or the Redis hot path. This catches a herd spread across many IPs, which the rate limiter alone wouldn't. `/health` and `/metrics` opt out via a per-route pass-through `pressureHandler` so containers don't flap.

The heavier next step is a virtual waiting room (signed admission tokens +
batch admission, as in Shopify's checkout throttle or Queue-it), which admits
users in controlled waves rather than rejecting them. Documented as a future
progression, not built.

## Production identity

The take-home ships a one-step session (`POST /api/session {identifier}` →
signed HTTP-only cookie) because the brief asks for an identifier input and a
verification step adds demo friction without changing the concurrency story.
The production upgrade slots in before the cookie is issued and changes
nothing downstream:

1. `POST /api/session/request` issues a short-lived 6-digit code (or magic link) delivered out of band (email/SMS).
2. `POST /api/session/verify` exchanges it for the same session cookie, with a constant-time compare, a per-(code, IP) attempt cap so a third party cannot burn the victim's budget, a global per-code backstop, and one-time consumption.

The out-of-band step is what makes identity ownership real; without it, "one
item per user" means one item per claimed string, and the per-IP session cap
is the only thing pricing identity minting. Everything below the session layer
is keyed on the canonicalized `userId` either way, so the upgrade is additive.

## Observability & SLOs

- Metrics: each worker exposes Prometheus metrics on `GET /metrics` (internal scrape only; nginx does not route it): purchase decisions by outcome, a route-labeled duration histogram, an in-flight gauge fed by the load shedder, and process defaults. A flash sale is a counters-and-tails problem; metrics + request ids were chosen over OpenTelemetry tracing, which would add infrastructure with nothing to view it at this scope.
- Request ids: nginx stamps `X-Request-Id` (always overwritten, so a client cannot inject one) and logs it; Fastify adopts it and echoes it on responses. One id stitches the edge log, the worker log, and a client bug report together.
- SLOs (CI-enforced via k6 thresholds): error rate < 1%, p95 < 300ms and p99 < 800ms across all requests with a dedicated purchase budget, and oversell = 0; the `purchased ≤ TOTAL_STOCK` threshold plus the sold-out teardown gauges fail the build on a single violation.

## Scaling next: stock bucketing (the hot-key ceiling)

The single `sale:{id}:stock` key is serialized by Redis's single thread, so
one node tops out around ~100k–200k ops/s. For a product hot enough to exceed
that, the industry fix (Alibaba/Trip.com seckill) is stock bucketing: split
the inventory into N sub-counters and spread contention across them.

- Seed `N` buckets, e.g. `sale:{id}:stock:0 … :N-1`, each holding `totalStock / N`.
- On purchase, the Lua script deducts from a bucket chosen by hashing the `userId` (stable per user) or round-robin; if that bucket is empty, fall through to the next.
- On Redis Cluster the buckets live on different slots (drop them out of the `{saleId}` hash tag), so deductions parallelize across shards.

Trade-off: buckets can report "sold out" while another bucket still has stock,
so a small rebalancing pass is needed near the end of the sale. Adopt only
when a single key is genuinely the bottleneck; for one product at moderate
scale, the single key is simpler and correct.

## Scaling next: a dedicated broker (Redpanda/Kafka) via outbox + relay

Redis Streams serves here as the message bridge (atomic `XADD` inside the
decision, consumer groups, PEL/`XAUTOCLAIM` replay, a dead-letter stream). At
larger scale or for cross-system fan-out you'd move to a dedicated log broker
(Redpanda/Kafka) for partitioning, retention, and replayable offsets.

The catch: you cannot atomically commit across Redis and Kafka (the dual-write
problem), so the correct pattern is the transactional outbox:

- Keep the Lua `XADD` exactly as-is; it becomes the atomic outbox (the order event commits in the same step as the stock decrement).
- Add a relay: a dumb pump that reads the outbox stream and publishes to the broker with `acks=all` + idempotent producer, retrying transient broker outages and only `XACK`-ing after the broker confirms.
- The consumer reads the broker into Postgres. This is where the dead-letter queue belongs in a Kafka pipeline: a dead-letter topic for genuinely poison messages, with transient DB errors retried (offset uncommitted, backoff) rather than dead-lettered. The idempotent insert stays mandatory.

This was scoped out because the Redis-Streams pipeline already provides an
atomic outbox, at-least-once delivery, and dead-lettering; the broker swap is
a scale-out refinement rather than a correctness fix.
