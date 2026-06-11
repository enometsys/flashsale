# Architecture

## Guiding principle

The **only globally-serialized operation in the entire system is one O(1) Redis Lua script.** Everything else — API workers, persistence consumers — is stateless and scales horizontally.

- **Redis** is the hot-path source of truth for the purchase _decision_ (stock + one-per-user dedup).
- **PostgreSQL** is the durable source of truth for the order _ledger_.
- A **queue** (Redis Streams) decouples the two so a user never waits on a database write.

## Component overview

| Component                 | Role                                                                                          | Implemented locally as                                                                                                                                                                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Load Balancer**         | Rate-limit + round-robin across stateless workers, timeouts + next-upstream retry             | Nginx container; `resolver` + variable `proxy_pass` re-resolves the service DNS per request. Health checking is container-level: each service's Docker `HEALTHCHECK` (hitting `/health`) gates compose ordering; nginx relies on timeouts/retry, not active probes |
| **API Workers**           | Stateless Fastify app; verified-identifier session, Helmet, rate limiting; run the Lua script | N replicas of the `server` image                                                                                                                                                                                                                                   |
| **Redis**                 | Atomic inventory counter + per-user dedup set + sale metadata + order stream                  | `redis:7.4-alpine` with AOF, single node (HA documented as conceptual)                                                                                                                                                                                             |
| **Message Queue**         | Decouple fast reservation from slow durable write; at-least-once replay                       | Redis Streams + consumer group (native PEL / `XAUTOCLAIM`)                                                                                                                                                                                                         |
| **Persistence Consumers** | Drain the stream → idempotent insert into Postgres; scale independently                       | N replicas of the `consumer` image                                                                                                                                                                                                                                 |
| **PostgreSQL**            | Durable order ledger + correctness backstop via UNIQUE constraints; reconciliation source     | `postgres:16-alpine`                                                                                                                                                                                                                                               |
| **Frontend**              | Status display, user-id input, Buy Now, feedback                                              | React + Vite SPA                                                                                                                                                                                                                                                   |

## System diagram

```mermaid
flowchart TD
    subgraph Clients
      U["Thousands of Users<br/>(React SPA)"]
    end
    U -->|HTTPS| LB["Nginx<br/>Load Balancer"]
    LB --> W1["API Worker 1<br/>Fastify · stateless"]
    LB --> W2["API Worker 2"]
    LB --> W3["API Worker N"]

    subgraph HotPath["Hot Path — synchronous, O(1)"]
      R[("Redis<br/>stock counter · buyers set<br/>sale meta · orders stream<br/>EVALSHA atomic Lua")]
    end
    W1 -->|EVALSHA purchase.lua| R
    W2 --> R
    W3 --> R

    R -->|"XADD (in same atomic script)"| S{{"Redis Stream<br/>sale:orders"}}
    S -->|"consumer group · at-least-once"| C1["Persistence Consumer 1"]
    S --> C2["Persistence Consumer M"]
    C1 -->|"INSERT ... ON CONFLICT (reservation_id) DO NOTHING"| DB[("PostgreSQL<br/>orders ledger<br/>UNIQUE(sale_id,user_id), UNIQUE(reservation_id)")]
    C2 --> DB

    DB -. "reconciliation job" .-> R
    R -. "status & 'did I win' reads" .-> W1

    classDef sync fill:#e3f2fd,stroke:#1565c0;
    classDef async fill:#fff3e0,stroke:#e65100;
    class R,LB,W1,W2,W3 sync;
    class S,C1,C2,DB async;
```

Three flows:

1. **Synchronous purchase path** — `User → Nginx → Worker → Redis Lua`, returns in low milliseconds.
2. **Asynchronous persistence path** — `Redis Stream → Consumer → Postgres`, eventual and replayable.
3. **Reads / reconciliation** — status and "did I win" are served from Redis; an implemented job (`npm run -w @flashsale/consumer reconcile`) reconciles Redis ↔ Postgres.

## Concurrency-control core (the centerpiece)

Redis executes Lua scripts atomically on a single thread. The window check, the per-user dedup, the stock decrement, and the durable enqueue therefore happen as **one indivisible step** — no interleaving, no distributed lock, no client-side retry loop.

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
local t = redis.call('TIME')                                -- Redis's own clock
local now = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)
if now < tonumber(meta[1]) then return -3 end               -- NOT_STARTED
if now > tonumber(meta[2]) then return -2 end               -- ENDED
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return 1 end  -- ALREADY_PURCHASED
local stock = tonumber(redis.call('GET', KEYS[1]) or '0')
if stock <= 0 then return -1 end                            -- SOLD_OUT
redis.call('DECR', KEYS[1])
redis.call('SADD', KEYS[2], ARGV[1])
redis.call('XADD', KEYS[3], '*',                            -- untrimmed: see below
  'user', ARGV[1], 'rid', ARGV[2], 'ts', now, 'product', meta[3])
return 0                                                     -- SUCCESS
```

Why it is correct:

- **No overselling** — the `stock <= 0` guard and the `DECR` are in the same atomic script; two concurrent calls cannot both pass the guard.
- **One item per user** — `SISMEMBER` + `SADD` are atomic; a user firing 100 parallel buys decrements exactly once and subsequent calls return `ALREADY_PURCHASED`.
- **No lost orders** — `XADD` is in the same atomic unit as the decision, closing the crash window between "stock taken" and "order enqueued."
- **No clock skew, no stale window** — the time and the window (`startMs`/`endMs`) are read from Redis itself inside the script, so the check can't be corrupted by a skewed API replica clock or a stale server-side cache.
- **Idempotent on retry** — `reservationId` is derived deterministically from `(saleId, userId)` (not a fresh UUID), so a retried purchase carries the _same_ id and the consumer's `ON CONFLICT (reservation_id)` dedups it end-to-end rather than tripping the `(sale_id, user_id)` backstop and looking like an anomaly.
- **Stream left untrimmed** — the stream is already naturally bounded (one entry per successful purchase, at most `totalStock`). Inline `MAXLEN` trimming was removed because, with the threshold equal to the item count, approximate trimming could evict an entry the consumer hadn't yet persisted (`XAUTOCLAIM`'s deleted-entries reply now logs loudly if that ever happens). Retention is owned by the consumer / ops.

Keys are wrapped in a `{saleId}` **hash tag** so all four land on the same Redis Cluster slot. The script is registered once and invoked with `EVALSHA` (ioredis falls back to `EVAL` on first use).

## Fault tolerance

- **Worker crash** — workers are stateless, so Nginx routes around a dead one. Client retries are idempotent (same `userId` → at most one win).
- **Crash between decision and enqueue** — impossible; `XADD` runs inside the atomic script.
- **Consumer crash** — the Redis Streams consumer group keeps unacknowledged entries in its Pending Entries List (PEL). Another consumer reclaims them with `XAUTOCLAIM`, draining the _entire_ PEL via the returned cursor (not just the first batch) → **at-least-once** delivery.
- **At-least-once → effectively-once writes** — the consumer does `INSERT ... ON CONFLICT (reservation_id) DO NOTHING`; the unique constraint makes duplicate delivery a no-op. A _different_ reservation for an already-winning `(sale_id, user_id)` is surfaced as an anomaly (not silently swallowed). (True cross-system exactly-once is impossible; we achieve exactly-once _effects_ via the idempotency key.)
- **Unprocessable entries** — a malformed entry, or one that fails repeatedly (> `MAX_DELIVERIES`), is moved to a **dead-letter stream** rather than dropped or looped forever.
- **Redis unavailable** — the purchase path _fails closed_ (HTTP 503); we never fall back to the DB and risk overselling. Production answer: Redis replica + Sentinel/Cluster failover.
- **Durability window** — Redis runs AOF with `appendfsync everysec`, so a hard crash can lose up to ~1s of writes. The stock decrement, buyer record, and stream entry are written in one script, so they are lost _together_ (consistent — an under-count, never an oversell). `appendfsync always` or a replica with `WAIT` narrows the window at a latency cost.
- **Reconciliation (implemented)** — `services/consumer/src/reconcile.ts` (`npm run -w @flashsale/consumer reconcile`) compares the Redis buyers set against the Postgres order count: `pending > 0` is consumer lag (should converge to 0), and `persisted > buyers` is an anomaly that exits non-zero so a cron/alert can fire. This is the backstop for the AOF window and for any lost-before-persistence entry. Postgres is the authoritative final ledger; automated replay/repair is the documented next step.

## Bottleneck analysis

| Bottleneck                                | Mitigation                                                                                                                                                                                                                                                |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DB row-lock on inventory                  | Decision moved to single-threaded Redis; the DB only does async inserts, never the hot decrement                                                                                                                                                          |
| Synchronous DB writes on the request path | Queue + async consumers; the response never waits on Postgres                                                                                                                                                                                             |
| Single Redis throughput                   | One round-trip Lua (>100k ops/s on a single node); Redis Cluster with hash-tagged keys is the scale path                                                                                                                                                  |
| Worker saturation                         | Stateless → add replicas behind Nginx (the headline scaling story); each worker also **sheds load** above an in-flight cap (`503 BUSY`) so a saturated event loop fails fast instead of collapsing                                                        |
| Thundering herd at sale start             | **Admission control** — per-IP rate limiting (nginx + Fastify) bounds each client's rate, in-flight load shedding bounds a worker's total concurrency; frontend backs its poll off once the sale ends; `status` is a candidate for a short-TTL edge cache |
| Consumer lag                              | Consumers scale independently; the stream buffers; backpressure never reaches the user                                                                                                                                                                    |

The headline: the only globally-serialized operation is one O(1) Lua script; everything else scales horizontally.

## Implemented vs. conceptual

**Implemented and live in this repo:** Nginx LB, multiple Fastify workers, Redis + Lua, Redis Streams + real consumer(s), Postgres with unique constraints, React SPA, and the full test suite including stress.

**Implemented security & admission control:** **verified-identifier session** (a two-step `request`→`verify` challenge issues a signed HTTP-only cookie; identity is never trusted from the request body, a per-code attempt cap blocks brute force, and `request` is the most tightly rate-limited endpoint to bound identity churn), per-IP **rate limiting** (nginx + Fastify; the Fastify limiter is registered so its `onRoute` hook actually applies to the routes — see note below), **in-flight load shedding** (a per-worker concurrency cap that returns `503 BUSY` before the hot path — `MAX_INFLIGHT`), Helmet security headers + a CSP at the SPA's nginx, a CORS allowlist (no `*` with credentials in production), a `crypto.timingSafeEqual` admin-token check, and a token-gated admin reset that is **off by default**.

> **Rate-limit registration note.** `@fastify/rate-limit` attaches per-route limits via an `onRoute` hook, which only sees routes registered _after_ the plugin finishes loading. The sale routes are therefore registered inside a child plugin that loads after the limiter, so the global and per-route caps actually apply (registering them synchronously on the root would silently no-op the limiter).

**Conceptual / documented only:** real out-of-band code delivery (the verification step is built, but with no email/SMS provider the code is returned to the client via `AUTH_REVEAL_CODES`; wiring a provider and setting it `false` is what makes identity ownership real), Redis HA (Sentinel/Cluster + replica failover; keys are already hash-tagged for Cluster), cloud autoscaling/ALB, a payment step with reservation TTL to release unpaid stock, and multi-region concerns. Each is called out explicitly so the gap is a deliberate scoping choice, not an oversight.

## Key trade-offs

- **Lua vs `WATCH`/`MULTI` vs Redlock** — Lua is one round-trip with no retry loop and no lock contention. `WATCH`/`MULTI` forces client-side retries under contention (worse tail latency). A distributed lock (Redlock) serializes _all_ buyers and kills throughput.
- **Redis (decision) + Postgres (ledger) split** — instant feedback plus a durable, queryable audit trail, at the cost of eventual consistency between the two — bounded by consumer lag and repaired by reconciliation.
- **Redis Streams vs RabbitMQ** — Streams was chosen for one fewer container and native PEL/replay semantics; RabbitMQ is a drop-in alternative.
- **`remaining` is advisory** — the Lua script is the sole authority, so a stale "1 left" that resolves to `SOLD_OUT` is expected behavior, not a bug.
- **Verified-identifier session** — identity is bound to a signed cookie only after a `request`→`verify` challenge and read server-side, so it can't be spoofed per request; the verification step + per-code brute-force cap + per-IP throttling on `request` raise the cost of minting many identities. With mocked delivery this is demoable; with a real provider (code `false`) it becomes genuine anti-sybil.
- **Window governed by Redis `TIME`** — read inside the Lua script, so the boundary check is immune to API-replica clock skew (relies on Redis 7+ effects replication to stay deterministic).

## Admission control

The biggest real-world lever in a flash sale is _not letting most requests reach the inventory counter_. Two complementary layers are implemented:

1. **Rate limiting (per-client _rate_)** — nginx at the edge plus `@fastify/rate-limit` (Redis-backed, shared across workers) bound how many requests a single IP may make per window; excess gets `429 RATE_LIMITED`. This kills the "one client spamming Buy Now" storm.
2. **Load shedding (per-worker _concurrency_)** — each worker admits at most `MAX_INFLIGHT` concurrent requests; beyond that it replies `503 BUSY` immediately in an `onRequest` hook, before auth or the Redis hot path. This protects the event loop from a thundering herd that's spread across many IPs (which the rate limiter alone wouldn't catch). `/health` is never shed so containers don't flap.

These are the 80/20 of industry admission control. The heavier next step is a **virtual waiting room** (signed admission tokens + batch admission + frontend polling, à la Shopify's checkout throttle / Queue-it), which admits users in controlled waves rather than rejecting them — documented as a future progression, not built.

## Scaling next: stock bucketing (the hot-key ceiling)

The single `sale:{id}:stock` key is serialized by Redis's single thread, so one node tops out around ~100k–200k ops/s. For a product hot enough to exceed that, the industry fix (Alibaba/Trip.com seckill) is **stock bucketing**: split the inventory into _N_ sub-counters and spread contention across them.

- Seed `N` buckets, e.g. `sale:{id}:stock:0 … :N-1`, each holding `totalStock / N`.
- On purchase, the Lua script deducts from a bucket chosen by hashing the `userId` (stable per user) or round-robin; if that bucket is empty, fall through to the next.
- On Redis Cluster the buckets live on different slots (drop them out of the `{saleId}` hash tag), so deductions parallelize across shards.

**Trade-off:** buckets can report "sold out" while another bucket still has stock (transient false-negative), so a small rebalancing/spillover pass is needed near the end of the sale. Adopt only when a single key is genuinely the bottleneck — for one product at moderate scale, the single key is simpler and correct.

## Scaling next: a dedicated broker (Redpanda/Kafka) via outbox + relay

Redis Streams serves here as the message bridge, and it's a legitimate one (atomic `XADD` inside the decision, consumer groups, PEL/`XAUTOCLAIM` replay, a dead-letter stream). At larger scale or for cross-system fan-out you'd move to a **dedicated log broker** (Redpanda/Kafka, the open-source analogue of Alibaba's RocketMQ) for partitioning, retention, and replayable offsets.

The catch: you **cannot atomically commit across Redis and Kafka** (the dual-write problem), so the correct pattern is the **transactional outbox**:

- Keep the Lua `XADD` exactly as-is — it becomes the **atomic outbox** (the order event is committed in the same step as the stock decrement).
- Add a **relay**: a "dumb pump" that reads the outbox stream and publishes to the broker with `acks=all` + idempotent producer, retrying transient broker outages and only `XACK`-ing after the broker confirms. It needs no dead-letter logic of its own — the outbox + at-least-once retry _is_ the guarantee, and the entries come from our own trusted Lua.
- The **consumer** reads the broker → Postgres. This is where the **dead-letter queue belongs** in a Kafka pipeline — a dead-letter _topic_ (`orders.DLT`) for genuinely non-retryable (poison) messages, with transient DB errors retried (offset uncommitted, backoff, circuit breaker) rather than dead-lettered. The idempotent insert stays mandatory.

This was scoped out deliberately: the Redis-Streams implementation already provides an atomic outbox, at-least-once delivery, and dead-lettering, so the broker swap is a scale-out refinement rather than a correctness fix. References: [microservices.io — Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html), [Kai Waehner — Error Handling via DLQ in Kafka](https://www.kai-waehner.de/blog/2022/05/30/error-handling-via-dead-letter-queue-in-apache-kafka/).
