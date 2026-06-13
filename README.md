# Flash Sale System

A flash-sale backend and storefront for a single limited-stock product, built
to hold two invariants under thousands of concurrent buyers: no overselling,
and at most one item per user.

All concurrency control lives in one atomic Redis Lua script. Redis executes
scripts single-threaded, so the window check, per-user dedup, stock decrement,
and durable enqueue happen as one indivisible step. There is no distributed
lock and no optimistic-retry loop. Everything else (API workers, persistence
consumers) is stateless and scales horizontally.

- Backend: Node.js + Fastify (TypeScript)
- Hot path: Redis (atomic Lua), which decides each purchase
- Queue: Redis Streams (consumer group, at-least-once)
- Ledger: PostgreSQL, the durable order record
- Edge: Nginx load balancer over stateless workers
- Frontend: React + Vite (shadcn/ui)

## Architecture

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

The Lua script ([`purchase.lua`](services/server/src/lua/purchase.lua)) holds
all three correctness properties in one atomic step: the stock check and
decrement can't interleave (no overselling), the buyer-set check and insert
can't either (one item per user), and the XADD to the order stream is part of
the same step (no crash window between "stock taken" and "order recorded").
The reservation id is derived from `(saleId, userId)`, so redelivery and
retries hit the consumer's `ON CONFLICT DO NOTHING` insert and the flow is
idempotent end to end.

The script walkthrough, fault-tolerance model, bottleneck analysis, and
scale-out paths are in [docs/architecture.md](docs/architecture.md). The API
contract is in [docs/api-spec.md](docs/api-spec.md), with a generated OpenAPI
spec at [docs/openapi.json](docs/openapi.json) (drift-gated in CI).

## Design choices & trade-offs

| Decision                                   | Why                                                                                                                                                                                         | Trade-off                                                                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lua script for the decision                | One round-trip, no lock contention, no retry loop                                                                                                                                           | More logic in Redis; kept tiny and well-tested                                                                                                                                           |
| Redis (decision) + Postgres (ledger) split | Instant user feedback plus a durable, queryable audit                                                                                                                                       | Eventual consistency between the two, bounded by consumer lag and repaired by reconciliation                                                                                             |
| Postgres→Redis boot hydration              | AOF `everysec` can rewind Redis ~1s past orders already persisted, the one seam where a unit could be resold. A boot job rebuilds buyers/stock from the ledger before workers admit traffic | Reusing a `saleId` continues that sale (its rows hydrate back); a fresh run needs a new `saleId` or a cleared ledger                                                                     |
| Redis Streams for the queue                | Queue semantics (acks, replay, dead-lettering) with no separate broker container; native PEL + `XAUTOCLAIM`                                                                                 | Not a full broker; the scale path is a dedicated log broker via outbox + relay ([architecture.md](docs/architecture.md#scaling-next-a-dedicated-broker-redpandakafka-via-outbox--relay)) |
| `remaining` is advisory                    | The Lua script is the sole authority                                                                                                                                                        | A stale "1 left" followed by `SOLD_OUT` is expected, not a bug                                                                                                                           |
| Stateless workers behind Nginx             | Scale out by adding replicas; no sticky sessions                                                                                                                                            | All state must live in an external store                                                                                                                                                 |
| One-step cookie session                    | `POST /api/session` binds the identifier to a signed HTTP-only cookie; purchase reads identity from the cookie only, and session creation is rate-limited per IP                            | The identifier is trusted as claimed (the brief asks only for an identifier); the production upgrade is specified in [docs/architecture.md](docs/architecture.md#production-identity)    |
| Per-IP rate limiting (nginx + Fastify)     | A flash sale is a prime abuse target; throttle at the edge and the app                                                                                                                      | A single-source load test must disable it (`RATE_LIMIT_MAX=0`)                                                                                                                           |
| Load shedding (`@fastify/under-pressure`)  | A worker over its event-loop-lag (or heap) budget fails fast with `503 BUSY` before the hot path; `/health` and `/metrics` are exempt so probes don't flap                                  | Sheds requests rather than queuing them; a waiting room would be gentler                                                                                                                 |
| Window check via Redis `TIME` inside Lua   | No dependence on API replica clocks; no time-of-check/time-of-use gap                                                                                                                       | Relies on Redis 7+ effects replication                                                                                                                                                   |
| Fail closed on Redis errors (503)          | Never risk overselling via a DB fallback                                                                                                                                                    | Availability dips if Redis is down; the answer is Redis HA                                                                                                                               |
| Drizzle (node-postgres) for the ledger     | Typed schema and query builder over the same `pg` pool; `onConflictDoNothing` expresses the idempotent insert natively                                                                      | Driver errors arrive wrapped, so the store unwraps them before SQLSTATE classification; schema changes ship as drizzle-kit migrations applied by `migrate()` at boot                     |
| ioredis over node-redis                    | `defineCommand` gives typed atomic Lua (auto `EVALSHA` with `EVAL` fallback), the best fit for a Lua-centric hot path                                                                       | ioredis is in maintenance mode, but the rate-limit plugin's store and the consumer's stream-reply parsing both depend on it; migration is mechanical and deferred                        |

### Scope

Implemented and running here: everything in the diagram, plus per-IP rate
limiting, in-flight load shedding, Prometheus `/metrics` with request-id
propagation, boot hydration, continuous reconciliation, dead-letter handling
with a replay CLI, and the full test suite.

Documented but not built (scoping decisions, each written up in
[docs/architecture.md](docs/architecture.md)): out-of-band identity
verification, Redis HA, payment with a reservation TTL, SSE/WebSocket status
push (jittered polling against the micro-cached status endpoint is cheaper at
spike), a virtual waiting room, OpenTelemetry tracing, and the two scale-out
paths: stock bucketing and a dedicated broker (Redpanda/Kafka via
transactional outbox).

## Project structure

npm-workspaces monorepo:

```
apps/
  web/         # React + Vite SPA
services/
  server/      # Fastify API + atomic Lua + seed (src/lua/purchase.lua is the core)
  consumer/    # Redis Streams → Postgres persistence worker (idempotent)
packages/
  shared/      # wire DTOs + ApiStatus enum + saleKeys Redis-key layout (@flashsale/shared)
infra/
  nginx/       # load-balancer config
test/
  load/        # k6 load suite (system-level)
docs/          # architecture.md, api-spec.md, openapi.json
docker-compose.yml
```

`dev`, `build`, `typecheck`, and `test` fan out across the workspaces. Each
package keeps its own unit/integration tests in its `test/` directory.

## Prerequisites

Docker (for the one-command full stack), or Node.js ≥ 24 plus a local
Redis/Postgres for the dev workflow.

## Quick start — full stack (Docker)

Brings up Nginx + 3 API workers + 2 consumers + Redis + Postgres and seeds the
sale. The session-signing secret is required and has no fallback:

```bash
export SESSION_SECRET=$(openssl rand -base64 32)
docker compose up -d --build
```

Open http://localhost:8080 for the UI, or use the API directly. Identity comes
from a signed HTTP-only session cookie, never from a request body:

```bash
curl http://localhost:8080/api/sale/status

# 1) Create a session for an identifier → sets the session cookie
curl -c jar.txt -X POST http://localhost:8080/api/session \
  -H 'content-type: application/json' -d '{"identifier":"alice@example.com"}'
# 2) Purchase + check, authenticated by the cookie
curl -b jar.txt -X POST http://localhost:8080/api/sale/purchase
curl -b jar.txt http://localhost:8080/api/sale/secured
```

Tear down with `docker compose down -v`.

The sale defaults to active for 1 hour from bring-up, 1000 units; override via
env (`TOTAL_STOCK`, `SALE_START`, `SALE_END`, see `.env.example`). Bring-up
runs two one-shot jobs before workers admit traffic: seed (skips a still-live
sale so a re-up can't wipe live buyers; `FORCE_SEED=true` overwrites) and
hydrate (rebuilds Redis buyers/stock from the Postgres ledger). Security
defaults: the admin reset endpoint is off unless `ADMIN_RESET_ENABLED=true`
with a ≥ 32-byte token, rate limiting is on, Redis/Postgres bind to loopback,
and the server refuses to boot in production with a weak or default secret.

## Local development

```bash
npm install
npm run infra:up        # Redis + Postgres in Docker
npm run seed            # seed the sale into Redis
npm run dev             # server (:3000) + consumer + web (:5173)
```

The Vite dev server proxies `/api` to the server, so open
http://localhost:5173. The Node processes read `process.env` directly with dev
defaults; a `.env` file is consumed only by `docker compose`.

## Testing

Tests need Redis and Postgres running (`npm run infra:up`). Layout: colocated
`src/*.test.ts` are unit tests; each package's `test/` directory holds
integration and stress suites. When the infra is down the integration suites
skip locally but fail loudly under `CI=1` — a gate that can't silently skip.

```bash
npm test                   # everything, across all workspaces
npm run test:unit          # server pure logic (no Redis)
npm run test:integration   # full request → Lua → response via Fastify .inject()
npm run stress             # deterministic concurrency-invariant tests
npm run test:e2e           # Playwright, real browser against the Docker stack
npm run -w @flashsale/consumer test
npm run -w @flashsale/web test
```

- Server unit: lifecycle boundaries, Lua-code → HTTP mapping, `SaleService`
  against a mocked Redis.
- Server integration: the full auth/purchase/status surface, including session
  tampering, window edges at exact-ms boundaries, rate limiting, and admin
  reset gating.
- Server stress (deterministic): 5,000 concurrent unique users against
  stock = 100 produce exactly 100 winners; 1,000 concurrent requests from one
  user produce exactly 1 win.
- Consumer: persist/ack, dead-lettering, stalled-entry reclaim across
  XAUTOCLAIM pages, idempotent writes against a real Postgres, boot hydration,
  and reconciliation drift cases.
- Frontend: purchase flow, session resume, outcome feedback, countdown, and
  the aria-live status region.
- E2e (Playwright, `test/e2e/`): a real browser through the full stack —
  sign-in → buy → secured, session resume on reload, one-win-per-user from a
  fresh browser, identity switch, live countdown/stock UI, and the sold-out
  rejection (the suite drains remaining stock, so seed a small sale). Run the
  stack with `TOTAL_STOCK=20 FORCE_SEED=true ADMIN_RESET_ENABLED=true
ADMIN_TOKEN=… RATE_LIMIT_MAX=0`, then `ADMIN_TOKEN=… npm run test:e2e`.
  An HTML report lands in `test/e2e/report/`.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs lint, format,
typecheck, the full test suite against service containers (server and consumer
run under coverage thresholds that fail the job), a contract drift gate
(`docs/openapi.json` and the generated web client types must match the route
schemas), then in the stress job: the Playwright e2e suite against the
composed stack, the k6 suite, and the reconcile gate — overselling anywhere
fails the build.

## Load test (k6)

The k6 suite drives the API workers directly (bypassing the edge rate limiter,
which would throttle a single-source flood) and writes a report
(`summary.json` + `report.html`) to `test/load/results/`; CI uploads both as
artifacts. The suite sizes its sellout math from `TOTAL_STOCK`, so seed the
matching stock:

```bash
export SESSION_SECRET=$(openssl rand -base64 32) ADMIN_TOKEN=$(openssl rand -hex 32)
export ADMIN_RESET_ENABLED=true RATE_LIMIT_MAX=0
TOTAL_STOCK=20000 FORCE_SEED=true docker compose up -d --build
TOTAL_STOCK=20000 docker compose --profile stress run --rm k6 run /scripts/flash-sale.js
# short profile (~2 min, what CI runs; pair with TOTAL_STOCK=3000):
#   ... run --rm -e PROFILE=ci k6 run /scripts/flash-sale.js
```

Four phased scenarios (~4.5 min total):

| Phase      | Model                           | What it covers                                                                                              |
| ---------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| spike      | closed, 0→1000 VUs over 30s     | Opening-bell herd; stable identities retry-mash Buy, so repeats test idempotency at peak load               |
| soak       | open, 200 arrivals/s × 180s     | Sustained demand at a held rate; one fresh buyer per arrival, so sellout lands mid-soak (~95s in at 20,000) |
| soak_reads | open, 100/s alongside           | Status polling with its own latency budget (exercises the per-worker micro-cache)                           |
| churn      | open, 300/s × 40s after sellout | Post-sellout pressure: repeat winners, fresh identities bouncing, status polls                              |

Identity allocation makes demand deterministic rather than machine-speed
dependent: the spike consumes at most `PEAK_VUS` units and the soak one unit
per arrival, so where stock runs out is arithmetic. Two `{scenario:soak}`
thresholds check the run actually observed the transition.

The oversell gate is a threshold on the client-side `purchased` counter
(`count <= TOTAL_STOCK`); it fails the run on a single excess winner and can't
be masked by the status endpoint's display-only clamp. Teardown invariants
(`remaining === 0`, `sold === totalStock`) are threshold-gated gauges, so a
violation fails the run and the report still gets written. Every `ApiStatus`
outcome has its own counter.

### Thresholds (CI-enforced)

| SLO                       | Threshold                                                  |
| ------------------------- | ---------------------------------------------------------- |
| Oversell                  | 0 (`purchased ≤ TOTAL_STOCK`)                              |
| Genuine failures          | < 1% (`http_req_failed`)                                   |
| Latency, all requests     | p95 < 300ms, p99 < 800ms                                   |
| Latency, per phase        | spike/churn p99 < 800ms; soak p95 < 150ms                  |
| Latency, status reads     | p99 < 200ms                                                |
| Sellout boundary observed | `purchased` and `sold_out` both > 0 in soak                |
| Ledger convergence        | buyers == persisted, 0 anomalies (reconcile gate after k6) |

### Measured results

Full profile on a laptop (Docker Desktop), stock = 20,000. All thresholds
passed; details in the generated report:

| Metric                     | Result                                                   |
| -------------------------- | -------------------------------------------------------- |
| Total requests             | 721,972 over 270s (~20k req/s during the 30s spike)      |
| Genuine failures           | 0.37% (2,661 / 721,972; budget < 1%)                     |
| Latency, spike             | med 25.6ms · p95 68.9ms · p99 100ms · max 327ms          |
| Latency, soak (200/s held) | med 0.6ms · p95 1.6ms · p99 3.5ms                        |
| Latency, status reads      | med 0.4ms · p95 1.2ms · p99 3.1ms                        |
| Winners                    | 20,000 / 20,000 stock, 0 oversold                        |
| Idempotent retries         | 307,555 `ALREADY_PURCHASED`, zero double-wins            |
| Sellout boundary           | observed mid-soak (19,004 purchased + 16,997 sold-out)   |
| Ledger                     | 20,000 buyers = 20,000 persisted, 0 pending, 0 anomalies |

Conditions are worst-case: one laptop runs the 3 workers, Redis, consumers,
Postgres, and the k6 generator itself, over loopback. The 0.37% failures are
connection-level rejections at the herd peak, not application errors. On
dedicated hardware the API tier scales by adding replicas until Redis becomes
the limit (~100k+ Lua decisions/s on a dedicated node); Postgres never sees
the spike, since it drains the stream asynchronously.

## Fault tolerance

```bash
# Kill a worker mid-load → Nginx routes around it; oversold stays 0.
docker compose up -d --scale server=2

# Kill a consumer → its unacked entries stay in the pending list and are
# reclaimed by another consumer (XAUTOCLAIM); no lost orders.
docker kill $(docker compose ps -q consumer | head -1)

# Reconcile Redis (buyers) against Postgres (orders).
npm run -w @flashsale/consumer reconcile

# Re-drive dead-lettered orders into Postgres (idempotent).
npm run -w @flashsale/consumer replay-dlq
```

Reconciliation is valid within a single seed epoch: a reset wipes Redis but
not Postgres, so a reconcile spanning a reset reports a false anomaly. Reset,
run, reconcile, in that order.

Durability limits: Redis runs AOF `everysec`, so a hard crash can lose ~1s of
writes. The decrement, buyer record, and stream entry are written in one
script, so they are lost together; the seam is an order persisted to Postgres
that Redis then forgets. Boot hydration closes it by rebuilding buyers/stock
from the ledger before workers admit traffic, and the consumer reconciles the
two stores continuously while running. `appendfsync always` narrows the
remaining window at a latency cost.

The full model is in [docs/architecture.md](docs/architecture.md#fault-tolerance).
