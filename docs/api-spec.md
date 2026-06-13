# API Specification

> The machine-readable spec is [`docs/openapi.json`](./openapi.json), generated
> from the Fastify route schemas that validate requests and serialize responses
> (`npm run -w @flashsale/server openapi`). CI fails if the committed file
> drifts from the code. Render it with any OpenAPI viewer. This page covers the
> semantics a schema can't express.

Base path: `/api`. JSON request and response bodies; outcomes ride in the JSON
`status` field even on 4xx, so clients always parse the body first.

## Identity & sessions

`POST /api/session` binds the browser to a claimed identifier: the server
canonicalizes it (trimmed, lowercased, so case variants of one email resolve
to one buyer) and signs it into an HTTP-only, SameSite=Lax session cookie
(plus `Secure` when `SECURE_COOKIES=true`). `POST /api/sale/purchase` and
`GET /api/sale/secured` derive `userId` from that cookie, never from a request
body or query, and return `401 UNAUTHENTICATED` without a valid session.
`POST /api/session/logout` clears the cookie; sessions are stateless JWTs, so
that is the complete logout semantics.

The take-home trusts the claimed identifier. In production an out-of-band
verification step (emailed code or magic link, constant-time compare, per-IP
attempt caps) slots in before the cookie is issued so a single actor can't
cheaply mint identities; see "Production identity" in
[architecture.md](./architecture.md). The per-IP rate limit on session creation
(`RATE_LIMIT_SESSION_MAX`, default 10/min) is the throttle in the meantime.

## Transport-level outcomes

Security headers are set by Helmet; CORS is an explicit allowlist. Per-IP rate
limiting (nginx + Fastify) returns `429 RATE_LIMITED`; on top of the global
cap (`RATE_LIMIT_MAX`, default 60/min), purchase has a tighter per-route cap
(`RATE_LIMIT_PURCHASE_MAX`, default 10 per 10s) and so does session creation
(`RATE_LIMIT_SESSION_MAX`, default 10/min). Under extreme load a worker sheds
a request at the door with `503 BUSY` (in-flight concurrency cap) before it
reaches the hot path; `/health` is never shed or throttled.

## Purchase outcomes

The HTTP status and `status` field are derived from the atomic Lua script's
return code. The table below is the full contract:

| Outcome                             | HTTP  | `status`              | Lua code |
| ----------------------------------- | ----- | --------------------- | -------- |
| Newly secured                       | `200` | `PURCHASED`           | `0`      |
| Idempotent repeat (already won)     | `200` | `ALREADY_PURCHASED`   | `1`      |
| Stock exhausted                     | `409` | `SOLD_OUT`            | `-1`     |
| Sale has ended                      | `403` | `SALE_ENDED`          | `-2`     |
| Sale not started                    | `403` | `SALE_NOT_STARTED`    | `-3`     |
| No/expired session                  | `401` | `UNAUTHENTICATED`     | —        |
| Rate limit exceeded                 | `429` | `RATE_LIMITED`        | —        |
| Shed under pressure (load shedding) | `503` | `BUSY`                | —        |
| Sale not seeded / Redis unavailable | `503` | `SERVICE_UNAVAILABLE` | `-4` / — |

Semantics worth noting:

- Idempotency: a winner retrying, even after the sale window closes, gets
  `ALREADY_PURCHASED` with a 2xx; the dedup check runs before the window check.
- `SOLD_OUT` is `409 Conflict`: the resource state prevents the action.
- The window check uses Redis's own clock (`TIME`) inside the Lua script, so it
  is immune to API-replica clock skew.
- `GET /api/sale/status`'s `remaining` is advisory; the Lua script is the sole
  authority. Seeing `1` and then receiving `SOLD_OUT` is expected behavior, and
  `serverTime` lets the client run a countdown without trusting the local
  clock.

## Operational endpoints

`POST /api/admin/reset` (dev/stress only) re-seeds stock and clears the buyers
set and order stream so stress runs are repeatable. Registered only when
`ADMIN_RESET_ENABLED=true` (otherwise `404`); requires a matching
`X-Admin-Token` header (constant-time compared, otherwise `401`); every call —
successful or not — is audit-logged. `GET /health` is the liveness probe Docker
`HEALTHCHECK` and the CI wait loop gate on (200 when Redis is reachable, else
503).
