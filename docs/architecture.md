# Architecture

## Guiding principle

The **only globally-serialized operation in the entire system is one O(1) Redis Lua script.** Everything else — API workers, persistence consumers — is stateless and scales horizontally.

- **Redis** is the hot-path source of truth for the purchase *decision* (stock + one-per-user dedup).
- **PostgreSQL** is the durable source of truth for the order *ledger*.
- A **queue** (Redis Streams) decouples the two so a user never waits on a database write.

## Component overview

| Component | Role | Implemented locally as |
|---|---|---|
| **Load Balancer** | Rate-limit + round-robin across stateless workers, timeouts/retry, health checks | Nginx container; `resolver` + variable `proxy_pass` re-resolves the service DNS per request to spread load across live replicas |
| **API Workers** | Stateless Fastify app; session auth, Helmet, rate limiting; run the Lua script | N replicas of the `server` image |
| **Redis** | Atomic inventory counter + per-user dedup set + sale metadata + order stream | `redis:7.4-alpine` with AOF, single node (HA documented as conceptual) |
| **Message Queue** | Decouple fast reservation from slow durable write; at-least-once replay | Redis Streams + consumer group (native PEL / `XAUTOCLAIM`) |
| **Persistence Consumers** | Drain the stream → idempotent insert into Postgres; scale independently | N replicas of the `consumer` image |
| **PostgreSQL** | Durable order ledger + correctness backstop via UNIQUE constraints; reconciliation source | `postgres:16-alpine` |
| **Frontend** | Status display, user-id input, Buy Now, feedback | React + Vite SPA |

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
3. **Reads / reconciliation** — status and "did I win" are served from Redis; a periodic job reconciles Redis ↔ Postgres.

## Concurrency-control core (the centerpiece)

Redis executes Lua scripts atomically on a single thread. The window check, the per-user dedup, the stock decrement, and the durable enqueue therefore happen as **one indivisible step** — no interleaving, no distributed lock, no client-side retry loop.

`services/server/src/lua/purchase.lua`:

```lua
-- KEYS[1] = stock counter   ("sale:{id}:stock")   -- {id} is a real Redis hash tag
-- KEYS[2] = buyers set      ("sale:{id}:buyers")
-- KEYS[3] = orders stream   ("sale:{id}:orders")
-- KEYS[4] = meta hash       ("sale:{id}:meta")
-- ARGV[1] = userId   ARGV[2] = reservationId (uuid → end-to-end idempotency)

local meta = redis.call('HMGET', KEYS[4], 'startMs', 'endMs', 'totalStock', 'productId')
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
redis.call('XADD', KEYS[3], 'MAXLEN', '~', meta[3], '*',
  'user', ARGV[1], 'rid', ARGV[2], 'ts', now, 'product', meta[4])
return 0                                                     -- SUCCESS
```

Why it is correct:

- **No overselling** — the `stock <= 0` guard and the `DECR` are in the same atomic script; two concurrent calls cannot both pass the guard.
- **One item per user** — `SISMEMBER` + `SADD` are atomic; a user firing 100 parallel buys decrements exactly once and subsequent calls return `ALREADY_PURCHASED`.
- **No lost orders** — `XADD` is in the same atomic unit as the decision, closing the crash window between "stock taken" and "order enqueued."
- **No clock skew, no stale window** — the time and the window (`startMs`/`endMs`) are read from Redis itself inside the script, so the check can't be corrupted by a skewed API replica clock or a stale server-side cache. `MAXLEN ~ totalStock` bounds stream growth.

Keys are wrapped in a `{saleId}` **hash tag** so all four land on the same Redis Cluster slot. The script is registered once and invoked with `EVALSHA` (ioredis falls back to `EVAL` on first use).

## Fault tolerance

- **Worker crash** — workers are stateless, so Nginx routes around a dead one. Client retries are idempotent (same `userId` → at most one win).
- **Crash between decision and enqueue** — impossible; `XADD` runs inside the atomic script.
- **Consumer crash** — the Redis Streams consumer group keeps unacknowledged entries in its Pending Entries List (PEL). Another consumer reclaims them with `XAUTOCLAIM`, draining the *entire* PEL via the returned cursor (not just the first batch) → **at-least-once** delivery.
- **At-least-once → effectively-once writes** — the consumer does `INSERT ... ON CONFLICT (reservation_id) DO NOTHING`; the unique constraint makes duplicate delivery a no-op. A *different* reservation for an already-winning `(sale_id, user_id)` is surfaced as an anomaly (not silently swallowed). (True cross-system exactly-once is impossible; we achieve exactly-once *effects* via the idempotency key.)
- **Unprocessable entries** — a malformed entry, or one that fails repeatedly (> `MAX_DELIVERIES`), is moved to a **dead-letter stream** rather than dropped or looped forever.
- **Redis unavailable** — the purchase path *fails closed* (HTTP 503); we never fall back to the DB and risk overselling. Production answer: Redis replica + Sentinel/Cluster failover.
- **Reconciliation** — a periodic job compares the Redis sold-count / buyers set against the Postgres order count; any drift triggers replay or an alert. Postgres is the authoritative final ledger.

## Bottleneck analysis

| Bottleneck | Mitigation |
|---|---|
| DB row-lock on inventory | Decision moved to single-threaded Redis; the DB only does async inserts, never the hot decrement |
| Synchronous DB writes on the request path | Queue + async consumers; the response never waits on Postgres |
| Single Redis throughput | One round-trip Lua (>100k ops/s on a single node); Redis Cluster with hash-tagged keys is the scale path |
| Worker saturation | Stateless → add replicas behind Nginx (the headline scaling story) |
| Thundering herd at sale start | Edge + app rate-limiting (implemented); frontend backs its poll off once the sale ends; `status` is a candidate for a short-TTL edge cache |
| Consumer lag | Consumers scale independently; the stream buffers; backpressure never reaches the user |

The headline: the only globally-serialized operation is one O(1) Lua script; everything else scales horizontally.

## Implemented vs. conceptual

**Implemented and live in this repo:** Nginx LB, multiple Fastify workers, Redis + Lua, Redis Streams + real consumer(s), Postgres with unique constraints, React SPA, and the full test suite including stress.

**Implemented security:** server-issued **session identity** (signed HTTP-only cookie via `POST /api/session`; identity never trusted from the request body), per-IP **rate limiting** (nginx + Fastify), Helmet security headers, a CORS allowlist, and a token-gated admin reset that is **off by default**.

**Conceptual / documented only:** Redis HA (Sentinel/Cluster + replica failover; keys are already hash-tagged for Cluster), cloud autoscaling/ALB, **verified accounts** (the session binds an *asserted* identifier but there's no password/email verification, so anti-sybil ultimately needs verified accounts + rate limiting), a payment step with reservation TTL to release unpaid stock, and multi-region concerns. Each is called out explicitly so the gap is a deliberate scoping choice, not an oversight.

## Key trade-offs

- **Lua vs `WATCH`/`MULTI` vs Redlock** — Lua is one round-trip with no retry loop and no lock contention. `WATCH`/`MULTI` forces client-side retries under contention (worse tail latency). A distributed lock (Redlock) serializes *all* buyers and kills throughput.
- **Redis (decision) + Postgres (ledger) split** — instant feedback plus a durable, queryable audit trail, at the cost of eventual consistency between the two — bounded by consumer lag and repaired by reconciliation.
- **Redis Streams vs RabbitMQ** — Streams was chosen for one fewer container and native PEL/replay semantics; RabbitMQ is a drop-in alternative.
- **`remaining` is advisory** — the Lua script is the sole authority, so a stale "1 left" that resolves to `SOLD_OUT` is expected behavior, not a bug.
- **Session-issued identity** — `userId` is bound to a signed cookie and read server-side, so it can't be spoofed per request; without account verification, rate limiting is the remaining anti-abuse layer.
- **Window governed by Redis `TIME`** — read inside the Lua script, so the boundary check is immune to API-replica clock skew (relies on Redis 7+ effects replication to stay deterministic).
