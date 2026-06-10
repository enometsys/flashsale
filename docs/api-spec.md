# API Specification

Base path: `/api`. JSON request and response bodies. Request validation is enforced by Fastify JSON schemas.

**Identity & auth.** A user identifies via `POST /api/session`, which sets a signed,
HTTP-only **session cookie**. `POST /api/sale/purchase` and `GET /api/sale/secured`
derive the `userId` from that cookie — it is never read from the request body or
query — and return `401 UNAUTHENTICATED` without a valid session. Security headers
are set by Helmet; CORS is restricted to an allowlist; per-IP **rate limiting**
(nginx + Fastify) returns `429 RATE_LIMITED` when exceeded. Under extreme load a
worker may also **shed** a request at the door with `503 BUSY` (in-flight
concurrency cap) before it reaches the hot path; `/health` is never shed.

All responses include `Content-Type: application/json`.

---

## `POST /api/session`

Identify and receive a session cookie. The body is the only place a client asserts
its identifier; thereafter identity comes from the cookie.

**Request body**

```json
{ "userId": "alice@example.com" }
```

`userId` must be 1–320 chars with at least one non-whitespace character.

**Response `200`** — sets `Set-Cookie: session=<jwt>; HttpOnly; SameSite=Lax` (plus `Secure` when `SECURE_COOKIES=true`).

```json
{ "userId": "alice@example.com" }
```

**Response `400`** — `{ "status": "INVALID_REQUEST" }` for a missing/blank/over-long identifier.

---

## `GET /api/sale/status`

Returns the current sale lifecycle and advisory stock.

**Response `200`**

```json
{
  "saleId": "ss-2026",
  "productId": "p1",
  "status": "active",
  "startTime": "2026-06-09T12:00:00.000Z",
  "endTime": "2026-06-09T13:00:00.000Z",
  "remaining": 990,
  "totalStock": 1000,
  "serverTime": "2026-06-09T12:05:00.000Z"
}
```

- `status` is one of `upcoming` | `active` | `ended`, derived from `serverTime` vs `startTime`/`endTime`.
- `serverTime` lets the client run a countdown without trusting the local clock.
- `remaining` is **advisory / display-only**. The atomic purchase script is the sole authority, so a user who sees `1` and then receives `SOLD_OUT` is observing expected behavior.

**Response `503`** — Redis unavailable or sale not yet seeded.

```json
{ "status": "SERVICE_UNAVAILABLE" }
```

---

## `POST /api/sale/purchase`

Attempt to purchase one unit. Requires a session cookie; the `userId` is taken from
it. No request body. Idempotent per user.

**Response** — the HTTP status and `status` field are derived from the Lua return code:

| Outcome | HTTP | `status` | Lua code |
|---|---|---|---|
| Newly secured | `200` | `PURCHASED` | `0` |
| Idempotent repeat (already won) | `200` | `ALREADY_PURCHASED` | `1` |
| Stock exhausted | `409` | `SOLD_OUT` | `-1` |
| Sale has ended | `403` | `SALE_ENDED` | `-2` |
| Sale not started | `403` | `SALE_NOT_STARTED` | `-3` |
| No/expired session | `401` | `UNAUTHENTICATED` | — |
| Rate limit exceeded | `429` | `RATE_LIMITED` | — |
| Shed by in-flight cap (load shedding) | `503` | `BUSY` | — |
| Sale not seeded / Redis unavailable | `503` | `SERVICE_UNAVAILABLE` | `-4` / — |

```json
{ "status": "PURCHASED", "userId": "alice@example.com" }
```

Notes:

- `ALREADY_PURCHASED` returns a 2xx because the user already holds the item — the request is retry-safe and idempotent.
- `SOLD_OUT` returns 409 Conflict (the resource state prevents the action).
- The window check uses Redis's own clock (`TIME`) inside the Lua script, so it is immune to API-replica clock skew.

---

## `GET /api/sale/secured`

Check whether the **session's** user has secured an item. Backed by `SISMEMBER` on the buyers set. Requires a session cookie.

**Response `200`**

```json
{ "userId": "alice@example.com", "secured": true }
```

**Response `401`** — no/expired session.

---

## `POST /api/admin/reset` (dev/stress only)

Re-seeds stock and clears the buyers set and order stream so stress runs are repeatable. Available only when `ADMIN_RESET_ENABLED=true` (otherwise `404`), and requires a matching `X-Admin-Token` header (otherwise `401`).

**Response `200`**

```json
{ "ok": true, "totalStock": 1000 }
```

---

## `GET /health`

Liveness/readiness probe used by Nginx and `docker-compose` healthchecks.

**Response `200`** — `{ "status": "ok" }` when Redis is reachable, otherwise `503`.
