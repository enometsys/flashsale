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
- **Hot-path store:** **Redis** (atomic Lua) — the source of truth for the purchase _decision_
- **Queue:** **Redis Streams** (consumer group, at-least-once)
- **Durable ledger:** **PostgreSQL** — the source of truth for the order _record_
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

_Simplified for readability (friendly key names, elided XADD fields). The literal
script — `KEYS[n]`/`ARGV[n]`, the `redis.call('TIME')` conversion, all stream
fields — is in [`purchase.lua`](services/server/src/lua/purchase.lua) and walked
through in [docs/architecture.md](docs/architecture.md)._

```lua
local meta = redis.call('HMGET', metaKey, 'startMs', 'endMs', 'productId')
if not meta[1] then return -4 end                         -- NOT_SEEDED (fail closed)
if redis.call('SISMEMBER', buyers, userId) == 1 then
  return 1                  -- ALREADY_PURCHASED: idempotent even after the window
end
local now = redis_now_ms()                                -- from redis.call('TIME'): no replica skew
if now < tonumber(meta[1]) then return -3 end             -- NOT_STARTED
if now > tonumber(meta[2]) then return -2 end             -- ENDED
if tonumber(redis.call('GET', stockKey) or '0') <= 0 then return -1 end  -- SOLD_OUT
redis.call('DECR', stockKey)
redis.call('SADD', buyers, userId)
redis.call('XADD', stream, '*', 'user', userId, 'rid', reservationId, ...)  -- durable order
return 0                                                   -- SUCCESS
```

- **No overselling** — the `stock <= 0` guard and the `DECR` are in the same atomic script; two concurrent calls can't both pass.
- **One item per user** — `SISMEMBER` + `SADD` are atomic; a user firing 100 parallel buys decrements exactly once.
- **No lost orders** — `XADD` is in the same atomic unit as the decision, closing the crash window between "stock taken" and "order written." The stream is left untrimmed (it is already naturally bounded by `totalStock`); trimming it inline could evict an entry the consumer hasn't persisted yet. `reservationId` is derived deterministically from `(saleId, userId)`, so a retried purchase reuses the same id and the consumer's `ON CONFLICT (reservation_id)` makes the whole flow idempotent end-to-end.

## Design choices & trade-offs

| Decision                                       | Why                                                                                                                                                                                                                                                                                                                                      | Trade-off                                                                                                                                                                                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Lua script** for the decision                | One round-trip, no lock contention, no retry loop                                                                                                                                                                                                                                                                                        | More logic in Redis; mitigated by keeping the script tiny and well-tested                                                                                                                                                        |
| **Redis (decision) + Postgres (ledger)** split | Instant user feedback + durable, queryable audit                                                                                                                                                                                                                                                                                         | Eventual consistency between the two — bounded by consumer lag, repaired by reconciliation                                                                                                                                       |
| **Redis Streams** for the queue                | One fewer container than RabbitMQ; native PEL + `XAUTOCLAIM` replay                                                                                                                                                                                                                                                                      | Not a full broker; RabbitMQ is a documented drop-in                                                                                                                                                                              |
| **`remaining` is advisory**                    | The Lua script is the sole authority                                                                                                                                                                                                                                                                                                     | A stale "1 left" → `SOLD_OUT` is expected, not a bug                                                                                                                                                                             |
| **Stateless workers behind Nginx**             | Scale out by adding replicas; no sticky sessions                                                                                                                                                                                                                                                                                         | Requires an external store for all state (which we have)                                                                                                                                                                         |
| **Verified-identifier session**                | Identity is bound to a signed, HTTP-only cookie only after a two-step challenge (`POST /api/session/request` → `POST /api/session/verify`), never trusted from the body. Issuing a session behind a verification step (+ a per-code brute-force cap + per-IP rate limiting on `request`) stops one actor cheaply minting many identities | Code delivery is mocked here (`AUTH_REVEAL_CODES`) since there's no email/SMS provider; with a real provider the code travels out of band and the abuse-resistance becomes real. Demo convenience returns the code to the client |
| **Per-IP rate limiting (nginx + Fastify)**     | A flash sale is a prime abuse/DoS target; throttle at the edge and the app                                                                                                                                                                                                                                                               | A single-source load test must disable it (`RATE_LIMIT_MAX=0`) since one IP isn't representative                                                                                                                                 |
| **In-flight load shedding (`MAX_INFLIGHT`)**   | Bounds a worker's total concurrency (not just per-IP rate); over the cap it fails fast with `503 BUSY` before the hot path, so a herd spread over many IPs can't collapse the event loop                                                                                                                                                 | Sheds whole requests rather than queuing them; a virtual waiting room is the gentler (future) alternative                                                                                                                        |
| **Window check via Redis `TIME` inside Lua**   | No dependence on (possibly skewed) API replica clocks; no time-of-check/time-of-use gap                                                                                                                                                                                                                                                  | Relies on Redis 7+ effects replication to stay deterministic                                                                                                                                                                     |
| **Fail closed on Redis errors (503)**          | Never risk overselling via a DB fallback                                                                                                                                                                                                                                                                                                 | Availability dips if Redis is down; answer is Redis HA (Sentinel/Cluster)                                                                                                                                                        |
| **ioredis over node-redis**                    | `defineCommand` gives first-class atomic Lua (auto `EVALSHA` with `EVAL` fallback) in one typed call — the cleanest fit for a Lua-centric hot path                                                                                                                                                                                       | redis.io now marks ioredis deprecated in favor of node-redis; it remains widely used and maintained for this scope, and node-redis v5's `scripts` option is the documented migration path                                        |

### Implemented vs. conceptual

- **Implemented & live here:** Nginx LB (rate-limited, with timeouts + retry), 3 Fastify workers (Helmet, CORS allowlist, session auth, rate limiting, in-flight load shedding), Redis + Lua, Redis Streams + 2 real consumers (dead-letter + poison handling), Postgres with unique constraints, React SPA, full test suite (server unit/integration/stress, consumer stream+DB, frontend component) incl. a k6 load test that asserts the no-oversell invariant.
- **Conceptual (documented, not built):** Redis HA failover, cloud autoscaling/ALB, verified user accounts + payment step with reservation TTL, multi-region clock sync, Redis Cluster (keys are already hash-tagged `sale:{id}:…` for it). See [docs/architecture.md](docs/architecture.md).
- **Documented scale-out paths (next progressions):** **stock bucketing** (split the hot `stock` key into N sub-counters once a single key nears its throughput ceiling) and a **dedicated log broker** (Redpanda/Kafka via the transactional-outbox + relay pattern, with a consumer-side dead-letter topic). Both are written up with their trade-offs in [docs/architecture.md](docs/architecture.md#scaling-next-stock-bucketing-the-hot-key-ceiling) — deliberately not built, since the Redis-Streams pipeline already provides an atomic outbox, at-least-once delivery, and dead-lettering.

## Project structure

An npm-workspaces monorepo with categorized, 2-levels-deep workspaces:

```
apps/
  web/         # React + Vite SPA
services/
  server/      # Fastify API + atomic Lua + seed (src/lua/purchase.lua is the core)
  consumer/    # Redis Streams → Postgres persistence worker (idempotent)
packages/
  contracts/   # wire DTOs + PurchaseResult enum + saleKeys Redis-key layout (@flashsale/contracts)
infra/
  nginx/       # load-balancer config
test/
  load/        # k6 load script (system-level load/stress)
docs/          # architecture.md, api-spec.md
docker-compose.yml  # full-stack orchestration
```

`apps/*` = frontends, `services/*` = runnable backend processes, `packages/*` = shared libraries, `infra/*` = runtime/deployment config, `test/*` = system-level load/stress tests (per-package unit/integration tests live in each package's own `test/`). `dev`, `build`, `typecheck`, and `test` fan out across the workspaces via `npm run … --workspaces`.

## Prerequisites

- **Docker** (for the one-command full stack), or
- **Node.js ≥ 22** + a local Redis/Postgres for the dev workflow.

> Upgrading an existing checkout? The Postgres image moved to 18, whose data
> layout differs — wipe old volumes once with `docker compose down -v`.

## Quick start — full stack (Docker)

Brings up Nginx + 3 API workers + 2 consumers + Redis + Postgres, and seeds the
sale automatically. The session-signing secret is deliberately **required** (a
committed fallback would neutralize the production boot guard), so generate one
first:

```bash
export SESSION_SECRET=$(openssl rand -base64 32)
docker compose up -d --build
```

Then open **http://localhost:8080** for the UI, or hit the API directly. Identity
comes from a signed, HTTP-only **session cookie** issued after a two-step
verification (request a code → verify it), not from the request body — so use a
cookie jar. In the demo the code is returned in the `request` response (mock
delivery, `AUTH_REVEAL_CODES=true`); in production it would be emailed.

```bash
curl http://localhost:8080/api/sale/status

# 1) Request a verification code for an identifier (demo returns it in the body)
CODE=$(curl -s -X POST http://localhost:8080/api/session/request \
  -H 'content-type: application/json' -d '{"identifier":"alice@example.com"}' \
  | sed -n 's/.*"code":"\([0-9]*\)".*/\1/p')
# 2) Verify the code → sets the session cookie
curl -c jar.txt -X POST http://localhost:8080/api/session/verify \
  -H 'content-type: application/json' -d "{\"identifier\":\"alice@example.com\",\"code\":\"$CODE\"}"
# 3) Purchase + check, authenticated by the cookie (no identifier in the body)
curl -b jar.txt -X POST http://localhost:8080/api/sale/purchase
curl -b jar.txt http://localhost:8080/api/sale/secured
```

Tear down with `docker compose down -v`.

> **Security defaults:** the admin reset endpoint is **disabled** by default and,
> when enabled in production, requires a >= 32-byte `X-Admin-Token`. Per-IP rate
> limiting is on (nginx + Fastify). `SESSION_SECRET` has **no fallback anywhere**:
> compose refuses to start without it, and the server refuses to boot under
> `NODE_ENV=production` with the dev sentinel or any secret shorter than 32
> bytes. Redis/Postgres ports bind to loopback only. Set `SECURE_COOKIES=true`
> when serving over HTTPS. See `.env.example`.

The sale defaults to **active for 1 hour starting at bring-up**, 1000 units. Override
via env (`TOTAL_STOCK`, `SALE_START`, `SALE_END`, `SALE_DURATION_MS`) — e.g.
`TOTAL_STOCK=50 docker compose up -d` — see `.env.example`. Re-running
`docker compose up` re-runs the one-shot seed container, but the seed **skips a
sale that is still live** (it would otherwise wipe live buyers and orders); pass
`FORCE_SEED=true` to overwrite anyway.

## Local development (without the full Docker stack)

```bash
npm install
npm run infra:up        # Redis + Postgres in Docker
npm run seed            # seed the sale into Redis
npm run dev             # server (:3000) + consumer + web (:5173) together
```

The Vite dev server proxies `/api` to the server, so open http://localhost:5173.

> **Where config comes from:** the Node processes read `process.env` directly
> and ship sensible dev defaults, so no `.env` file is needed for local dev.
> Override inline per command — e.g. `TOTAL_STOCK=10 npm run seed` or
> `RATE_LIMIT_MAX=0 npm run dev`. A `.env` file (see `.env.example`) is consumed
> **only by `docker compose`** for variable interpolation in
> `docker-compose.yml`; it is not loaded by the apps themselves.

## Testing

Tests need Redis **and** Postgres running (`npm run infra:up`).

```bash
npm test                   # everything, across all workspaces (npm run test --workspaces)
npm run test:unit          # server pure logic (no Redis)
npm run test:integration   # full request → Lua → response via Fastify .inject()
npm run stress             # deterministic concurrency-invariant tests
npm run -w @flashsale/consumer test   # stream → ack/DLQ/reclaim + idempotent Postgres writes
npm run -w @flashsale/web test        # React component tests
npm run -w @flashsale/server test:coverage   # coverage report
```

- **Server unit** — `deriveLifecycle` boundaries, Lua-code → HTTP-status mapping, and the `SaleService` class (mocked Redis: argument order to the Lua command, status clamping, fail-closed on un-seeded).
- **Server integration** — the verification flow (request→verify, unverified identifiers get no session, the 5-attempt brute-force cap), session-authenticated purchase, idempotent repeat (`ALREADY_PURCHASED`), `SOLD_OUT` = 409, window enforcement = 403, `secured` reflects state, `401` without a session, `503` when un-seeded, `/health`, admin reset token-gating, reset disabled → `404`, and per-IP rate limiting (`429 RATE_LIMITED`, keyed per client).
- **Server stress (deterministic)** — the correctness proof under contention:
  - 5,000 concurrent unique users against stock = 100 → **exactly 100 winners**, 0 oversold, exactly 100 durable orders enqueued.
  - 1,000 concurrent requests from the **same** user → **exactly 1 win**, one unit consumed, exactly one order enqueued.
- **Consumer** — the durable path: a valid entry persists, a malformed one is **dead-lettered** (not silently dropped), a stalled (delivered-but-unacked) entry is **reclaimed** (and the reclaim loop terminates), plus idempotent Postgres writes (`inserted` / `duplicate_reservation` / `duplicate_user`) against a real database.
- **Frontend** — `canBuy` gating per lifecycle state, the request→verify→purchase flow, resuming a still-valid session on mount, outcome→feedback mapping, the offline banner, the countdown formatter, and the `aria-live` status region.

### Quality gates

`npm run lint` (ESLint flat config — TypeScript, React hooks, jsx-a11y), `npm run format:check` (Prettier), and `npm run typecheck` (per-workspace `tsc`, including the web app and its tests) all run in CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) on Node 20 & 22, followed by the full test suite against Redis + Postgres service containers and the k6 stress job — which **fails the build** on any overselling.

## Stress test — load (k6)

The k6 test drives the API workers directly (`BASE_URL=http://server:3000`),
deliberately bypassing the edge rate limiter — which would _correctly_ throttle a
single-source flood — and asserts the no-oversell invariant in `teardown`. Run the
stack with reset enabled (k6 resets to a clean slate), a token, and rate limiting
off:

```bash
# Pass the SAME env to both commands — `compose run` otherwise recreates the
# `server` dependency with default env and disables the admin reset (setup 404).
# The admin token gets a generated value: in production mode the server requires
# >= 32 bytes when the reset endpoint is enabled.
export SESSION_SECRET=$(openssl rand -base64 32) ADMIN_TOKEN=$(openssl rand -hex 32)
export ADMIN_RESET_ENABLED=true RATE_LIMIT_MAX=0 AUTH_REVEAL_CODES=true
docker compose up -d --build
docker compose --profile stress run --rm k6 run /scripts/flash-sale.js
# tune load:  ... run --rm -e PEAK_VUS=2000 k6 run /scripts/flash-sale.js
```

Each iteration verifies a unique identifier (`request` → `verify` → cookie, which
is why the stack runs with `AUTH_REVEAL_CODES=true`) then attempts one purchase.
The oversell gate is a k6 **threshold** on the client-side `purchased` counter —
`count <= TOTAL_STOCK` — which **fails the run** on a single excess winner and
cannot be masked by the status endpoint's display-only `remaining` clamp. The
`teardown` additionally requires `remaining === 0` and `sold === totalStock`
(catching a vacuous run that sold nothing), so the invariant is machine-checked,
not eyeballed. `409 SOLD_OUT` is an expected status once stock is gone (not a
failure).

### Measured results

Ramp to **300 VUs over 30s** on a laptop (Docker Desktop), stock = 1000, each
iteration running the full `request → verify → purchase` flow:

| Metric                                                 | Result                                                |
| ------------------------------------------------------ | ----------------------------------------------------- |
| Total requests                                         | **571,929** (~19,100 req/s)                           |
| Iterations (full auth+purchase flows)                  | **190,642**                                           |
| Genuine failures (5xx / timeout)                       | **0.00%** (0 / 571,929)                               |
| Checks passed                                          | **100%** (381,287)                                    |
| `PURCHASED` (winners)                                  | **1000 / 1000 stock**                                 |
| **Oversold**                                           | **0**                                                 |
| Distinct buyers persisted to Postgres                  | **= winners**, lag 0 (eventual consistency converges) |
| `teardown` invariant (`remaining===0`, `sold===stock`) | **✓ passed**                                          |

The Postgres row is produced by the reconciliation job (`docker compose run --rm
consumer node services/consumer/dist/reconcile.js`, or host-side
`npm run -w @flashsale/consumer reconcile`), which CI now runs after the k6 job
and **fails on any anomaly** — so "no lost orders" is machine-checked through to
the ledger, not just at the stream.

The headline numbers — **0 oversold, exactly `stock` winners, 0 server errors**,
and a teardown that _fails the build_ on any violation — are the proof the
concurrency controls hold. (Throughput scales with the host; the in-process burst
tests show the Redis hot path resolving in well under a millisecond.)

### Why "no overselling" is guaranteed at every layer

1. **Redis** — the atomic Lua script can't decrement below zero or admit a user twice (window check, dedup, decrement, and durable enqueue are one indivisible step).
2. **Postgres** — `UNIQUE(sale_id, user_id)` and `UNIQUE(reservation_id)` are a hard backstop; the consumer's targeted `ON CONFLICT (reservation_id) DO NOTHING` makes at-least-once redelivery a no-op (effectively-once writes), while a genuine `(sale_id, user_id)` violation is surfaced loudly rather than masked.

## Fault tolerance (quick tour)

```bash
# Kill a worker mid-load → Nginx re-resolves and routes around it; oversold stays 0.
docker compose up -d --scale server=2     # simulate losing a worker (replicas are unnamed)

# Kill a consumer → its unacked entries stay in the stream's pending list and are
# reclaimed (XAUTOCLAIM, draining the whole PEL) by another consumer; no lost orders.
docker kill $(docker compose ps -q consumer | head -1)

# Reconcile Redis (buyers) against Postgres (orders) — drift detection + alert.
npm run -w @flashsale/consumer reconcile

# Re-drive dead-lettered orders into Postgres (idempotent, so always safe).
npm run -w @flashsale/consumer replay-dlq
```

> **Reconcile scope:** reconciliation is valid **within a single seed epoch**.
> The admin reset / a forced re-seed wipes Redis but deliberately not Postgres
> (the API has no Postgres dependency by design), so rows from earlier epochs
> remain in the ledger and a reconcile run that spans a reset will report a
> false `persisted > buyers` anomaly. Reset, run your scenario, reconcile —
> in that order.

**Durability honesty.** Redis runs AOF with `appendfsync everysec`, so a hard crash
can lose up to ~1s of writes. Because the stock decrement, buyer record, and stream
entry are written in one script, they are lost _together_ (consistent — an
under-count, never an oversell). The **reconciliation job** (`npm run -w
@flashsale/consumer reconcile`) compares the Redis buyers set against the Postgres
order count and flags drift (consumer lag vs. true loss), the backstop for that
window; `appendfsync always` or a replica with `WAIT` narrows it further at a
latency cost.

See [docs/architecture.md](docs/architecture.md#fault-tolerance) for the full model.
