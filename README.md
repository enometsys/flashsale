# High-Throughput Flash Sale System

A flash-sale platform for a single, limited-stock product built to stay correct
under a sudden surge of thousands of concurrent buyers: **no overselling, one
item per user, ever** — even when the same user fires a thousand requests at
once.

The entire concurrency-control story is **one atomic Redis Lua script**. Redis
runs scripts single-threaded with no interleaving, so the window check, the
per-user dedup, the stock decrement, and the durable enqueue all happen as one
indivisible step — no distributed lock, no optimistic-retry loop. Everything
else (API workers, persistence consumers) is stateless and scales horizontally.

- **Backend:** Node.js + **Fastify** (TypeScript)
- **Hot-path store:** **Redis** (atomic Lua) — the source of truth for the purchase *decision*
- **Queue:** **Redis Streams** (consumer group, at-least-once)
- **Durable ledger:** **PostgreSQL** — the source of truth for the order *record*
- **Load balancer:** **Nginx** across multiple stateless workers
- **Frontend:** **React** + Vite

## Architecture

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

    R -->|"XADD (same atomic script)"| S{{"Redis Stream<br/>sale:orders"}}
    S -->|"consumer group · at-least-once"| C1["Persistence Consumer 1"]
    S --> C2["Persistence Consumer M"]
    C1 -->|"INSERT ... ON CONFLICT DO NOTHING"| DB[("PostgreSQL<br/>orders ledger<br/>UNIQUE(reservation_id), UNIQUE(sale_id,user_id)")]
    C2 --> DB

    DB -. "reconciliation" .-> R
    R -. "status & 'did I win' reads" .-> W1

    classDef sync fill:#e3f2fd,stroke:#1565c0;
    classDef async fill:#fff3e0,stroke:#e65100;
    class R,LB,W1,W2,W3 sync;
    class S,C1,C2,DB async;
```

Full detail — fault tolerance, bottleneck analysis, the Lua script walkthrough —
is in **[docs/architecture.md](docs/architecture.md)**. The API contract is in
**[docs/api-spec.md](docs/api-spec.md)**.

### The concurrency core ([`services/server/src/lua/purchase.lua`](services/server/src/lua/purchase.lua))

```lua
if now < startMs then return -3 end                       -- NOT_STARTED
if now > endMs   then return -2 end                       -- ENDED
if redis.call('SISMEMBER', buyers, userId) == 1 then
  return 1                                                 -- ALREADY_PURCHASED (idempotent)
end
local stock = tonumber(redis.call('GET', stockKey) or '0')
if stock <= 0 then return -1 end                           -- SOLD_OUT
redis.call('DECR', stockKey)
redis.call('SADD', buyers, userId)
redis.call('XADD', stream, '*', 'user', userId, 'rid', reservationId, ...)  -- durable enqueue
return 0                                                   -- SUCCESS
```

- **No overselling** — the `stock <= 0` guard and the `DECR` are in the same atomic script; two concurrent calls can't both pass.
- **One item per user** — `SISMEMBER` + `SADD` are atomic; a user firing 100 parallel buys decrements exactly once.
- **No lost orders** — `XADD` is in the same atomic unit as the decision, closing the crash window between "stock taken" and "order written."

## Design choices & trade-offs

| Decision | Why | Trade-off |
|---|---|---|
| **Lua script** for the decision | One round-trip, no lock contention, no retry loop | More logic in Redis; mitigated by keeping the script tiny and well-tested |
| **Redis (decision) + Postgres (ledger)** split | Instant user feedback + durable, queryable audit | Eventual consistency between the two — bounded by consumer lag, repaired by reconciliation |
| **Redis Streams** for the queue | One fewer container than RabbitMQ; native PEL + `XAUTOCLAIM` replay | Not a full broker; RabbitMQ is a documented drop-in |
| **`remaining` is advisory** | The Lua script is the sole authority | A stale "1 left" → `SOLD_OUT` is expected, not a bug |
| **Stateless workers behind Nginx** | Scale out by adding replicas; no sticky sessions | Requires an external store for all state (which we have) |
| **`userId` as identity (no auth)** | Keeps the exercise focused | Production needs authenticated identity for one-per-user to mean anything |
| **Fail closed on Redis errors (503)** | Never risk overselling via a DB fallback | Availability dips if Redis is down; answer is Redis HA (Sentinel/Cluster) |

### Implemented vs. conceptual

- **Implemented & live here:** Nginx LB, 3 Fastify workers, Redis + Lua, Redis Streams + 2 real consumers, Postgres with unique constraints, React SPA, full test suite incl. stress.
- **Conceptual (documented, not built):** Redis HA failover, cloud autoscaling/ALB, real auth, a payment step with reservation TTL, multi-region clock sync. See [docs/architecture.md](docs/architecture.md).

## Project structure

A Turborepo monorepo with categorized, 2-levels-deep workspaces:

```
apps/
  web/         # React + Vite SPA
services/
  server/      # Fastify API + atomic Lua + seed (src/lua/purchase.lua is the core)
  consumer/    # Redis Streams → Postgres persistence worker (idempotent)
packages/
  sdk/         # PurchaseResult enum + API DTOs + Lua-code → HTTP mapping (@flashsale/sdk)
infra/
  nginx/       # load-balancer config
tools/
  load-test/   # k6 load script
docs/          # architecture.md, api-spec.md
docker-compose.yml  # full-stack orchestration
turbo.json     # build/dev/test task pipeline
```

`apps/*` = frontends, `services/*` = runnable backend processes, `packages/*` = shared libraries, `infra/*` = runtime/deployment config, `tools/*` = dev & test tooling. `dev`, `build`, and `test` run through Turborepo (`turbo run …`).

## Prerequisites

- **Docker** (for the one-command full stack), or
- **Node.js ≥ 20** + a local Redis/Postgres for the dev workflow.

## Quick start — full stack (Docker)

Brings up Nginx + 3 API workers + 2 consumers + Redis + Postgres, and seeds the
sale automatically:

```bash
docker compose up -d --build
```

Then open **http://localhost:8080** for the UI, or hit the API directly:

```bash
curl http://localhost:8080/api/sale/status
curl -X POST http://localhost:8080/api/sale/purchase \
  -H 'content-type: application/json' -d '{"userId":"alice@example.com"}'
curl "http://localhost:8080/api/sale/secured?userId=alice@example.com"
```

Tear down with `docker compose down -v`.

The sale defaults to **active for 1 hour starting at bring-up**, 1000 units. Override
via env in `docker-compose.yml` / `.env` (`TOTAL_STOCK`, `SALE_START`, `SALE_END`,
`SALE_DURATION_MS`) — see `.env.example`.

## Local development (without the full Docker stack)

```bash
cp .env.example .env
npm install
npm run infra:up        # Redis + Postgres in Docker
npm run seed            # seed the sale into Redis
npm run dev             # server (:3000) + consumer + web (:5173) together
```

The Vite dev server proxies `/api` to the server, so open http://localhost:5173.

## Testing

Tests need Redis running (`npm run infra:up`).

```bash
npm run test:unit          # pure logic: lifecycle boundaries, code→HTTP mapping (no Redis)
npm run test:integration   # full request → Lua → response via Fastify .inject()
npm run stress             # deterministic concurrency-invariant tests
npm test                   # all of the above
```

- **Unit** — `deriveLifecycle` boundary behavior and the Lua-code → HTTP-status mapping.
- **Integration** — purchase, idempotent repeat (`ALREADY_PURCHASED`), `SOLD_OUT` = 409, window enforcement = 403, `secured` reflects state, admin reset.
- **Stress (deterministic)** — the correctness proof under contention:
  - 5,000 concurrent unique users against stock = 100 → **exactly 100 winners**, 0 oversold, exactly 100 durable orders enqueued.
  - 1,000 concurrent requests from the **same** user → **exactly 1 win**, one unit consumed.

## Stress test — load (k6)

Against the full Dockerized stack (Nginx → workers → Redis → stream → consumers → Postgres):

```bash
docker compose up -d --build
npm run stress:k6
# or tune load:  docker compose --profile stress run --rm -e PEAK_VUS=2000 k6 run /scripts/flash-sale.js
```

Each k6 iteration uses a unique `userId`, so the number of `PURCHASED` outcomes
is capped at the seeded stock — overselling would show up as *more winners than
stock*, which never happens. `409 SOLD_OUT` is the correct response once stock is
gone, so it is registered as an expected status (not a failure).

### Measured results

Single clean run, ramp to **1000 VUs over 30s** on a laptop (Docker Desktop):

| Metric | Result |
|---|---|
| Total requests | **84,600** (~2,800 req/s) |
| Genuine failures (5xx / timeout) | **0.00%** |
| `PURCHASED` (winners) | **1000 / 1000 stock** |
| **Oversold** | **0** |
| Duplicate buyers (Postgres) | **0** |
| Redis sold-count vs Postgres durable count | **1000 == 1000** (eventual consistency converges) |
| Latency (median / p95) | ~35 ms / ~365 ms |

The headline numbers — **0 oversold, 0 duplicate buyers, exactly `stock`
winners, 0 server errors** — are the proof the concurrency controls hold. The p95
tail is dominated by Docker Desktop's userspace networking under 1000 concurrent
VUs on a single host; the in-process burst tests show the Redis hot path itself
resolving in well under a millisecond, and the median request is ~35 ms.

### Why "no overselling" is guaranteed at every layer

1. **Redis** — the atomic Lua script can't decrement below zero or admit a user twice.
2. **Postgres** — `UNIQUE(sale_id, user_id)` and `UNIQUE(reservation_id)` are a hard backstop; the consumer's `ON CONFLICT DO NOTHING` makes at-least-once redelivery a no-op (effectively-once writes).

## Fault tolerance (quick tour)

```bash
# Kill a worker mid-load → Nginx routes around it, oversold count stays 0.
docker compose kill server-1

# Kill a consumer → unacked entries sit in the stream's pending list and are
# reclaimed (XAUTOCLAIM) by another consumer on restart; no lost orders.
docker compose kill consumer-1 && docker compose start consumer-1
```

See [docs/architecture.md](docs/architecture.md#fault-tolerance) for the full model.
