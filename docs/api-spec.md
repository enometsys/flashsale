# API Specification

Base path: `/api`. JSON request and response bodies. Request validation is enforced by Fastify JSON schemas. `userId` is the identity (no authentication, per the project scope).

All responses include `Content-Type: application/json`.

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

Attempt to purchase one unit for `userId`. Idempotent per user.

**Request body**

```json
{ "userId": "alice@example.com" }
```

**Response** — the HTTP status and `status` field are derived from the Lua return code:

| Outcome | HTTP | `status` | Lua code |
|---|---|---|---|
| Newly secured | `200` | `PURCHASED` | `0` |
| Idempotent repeat (already won) | `200` | `ALREADY_PURCHASED` | `1` |
| Stock exhausted | `409` | `SOLD_OUT` | `-1` |
| Sale has ended | `403` | `SALE_ENDED` | `-2` |
| Sale not started | `403` | `SALE_NOT_STARTED` | `-3` |
| Missing/invalid `userId` | `400` | `INVALID_REQUEST` | — |
| Redis unavailable | `503` | `SERVICE_UNAVAILABLE` | — |

```json
{ "status": "PURCHASED", "userId": "alice@example.com" }
```

Notes:

- `ALREADY_PURCHASED` returns a 2xx because the user already holds the item — the request is retry-safe and idempotent.
- `SOLD_OUT` returns 409 Conflict (the resource state prevents the action).

---

## `GET /api/sale/secured?userId=...`

Check whether a user has secured an item. Backed by `SISMEMBER` on the buyers set.

**Response `200`**

```json
{ "userId": "alice@example.com", "secured": true }
```

**Response `400`** — missing `userId` query parameter.

---

## `POST /api/admin/reset` (dev/stress only)

Re-seeds stock and clears the buyers set and order stream so stress runs are repeatable. Available only when `ADMIN_RESET_ENABLED=true`; otherwise returns `404`.

**Response `200`**

```json
{ "ok": true, "totalStock": 1000 }
```

---

## `GET /health`

Liveness/readiness probe used by Nginx and `docker-compose` healthchecks.

**Response `200`** — `{ "status": "ok" }` when Redis is reachable, otherwise `503`.
