# API Specification

Base path: `/api`. JSON request and response bodies. Request validation is enforced by Fastify JSON schemas.

**Identity & auth.** Identity is established by a two-step **verification** flow:
`POST /api/session/request` issues a short-lived code for an identifier, and
`POST /api/session/verify` exchanges that code for a signed, HTTP-only **session
cookie**. Issuing a session only after a verified challenge (rather than trusting a
raw claim) means a single actor can't cheaply mint unlimited identities to drain
stock; per-IP rate limiting on `request` bounds churn further, and a per-code
attempt cap blocks brute force. Identifiers are **canonicalized** (trimmed,
lowercased) before they become identity, so case variants of one email resolve to
one buyer. `POST /api/sale/purchase` and `GET /api/sale/secured`
derive the `userId` from the cookie — it is never read from the request body or
query — and return `401 UNAUTHENTICATED` without a valid session. Security headers
are set by Helmet; CORS is restricted to an allowlist; per-IP **rate limiting**
(nginx + Fastify) returns `429 RATE_LIMITED` when exceeded. Under extreme load a
worker may also **shed** a request at the door with `503 BUSY` (in-flight
concurrency cap) before it reaches the hot path; `/health` is never shed.

> **Mock delivery.** With no email/SMS provider wired, the server returns the code
> in the `POST /api/session/request` response when `AUTH_REVEAL_CODES=true` (the
> default outside production, and enabled for the Docker demo). In production with
> real out-of-band delivery this is set to `false` and the code never returns to
> the client — that is what makes identity ownership meaningful.

All responses include `Content-Type: application/json`.

---

## `POST /api/session/request`

Step 1 of identity. Issues a verification code for `identifier` and "delivers" it
(mock delivery returns it in the response — see above). Overwrites any outstanding
code and starts a fresh attempt budget. Rate-limited per IP (default 5/min when
enabled; `RATE_LIMIT_REQUEST_MAX`).

**Request body**

```json
{ "identifier": "alice@example.com" }
```

`identifier` must be 3–320 chars matching a username/email shape
(`^[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?$`).

**Response `200`**

```json
{ "identifier": "alice@example.com", "code": "123456" }
```

`code` is present only when `AUTH_REVEAL_CODES=true` (mock delivery); omitted in production.

**Response `400`** — `{ "status": "INVALID_REQUEST" }` for a missing/blank/over-long/invalid identifier.

---

## `POST /api/session/verify`

Step 2 of identity. Exchanges a code for a session cookie. Enforces a 5-attempt cap
per (code, client IP) — so a third party can't burn the victim's attempts — plus a
30-attempt per-code backstop across all IPs, compares in constant time, and
consumes the code on success. Rate-limited per IP (default 20/min when enabled;
`RATE_LIMIT_VERIFY_MAX`).

**Request body**

```json
{ "identifier": "alice@example.com", "code": "123456" }
```

**Response `200`** — sets `Set-Cookie: session=<jwt>; HttpOnly; SameSite=Lax` (plus `Secure` when `SECURE_COOKIES=true`).

```json
{ "userId": "alice@example.com" }
```

**Response `401`** — `{ "status": "UNAUTHENTICATED" }` for a wrong/expired code or once the attempt cap is hit.

**Response `400`** — `{ "status": "INVALID_REQUEST" }` for a malformed body (code must be 6 digits).

---

## `POST /api/session/logout`

Clears the session cookie. Sessions are stateless JWTs, so clearing the cookie is
the complete logout semantics (there is no server-side session to revoke). No
request body; no authentication required (clearing an absent cookie is a no-op).

**Response `200`** — `{ "ok": true }` with a `Set-Cookie` that expires the `session` cookie.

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
it. No request body. Idempotent per user — an existing winner gets
`ALREADY_PURCHASED` even after the sale window closes. Rate-limited per IP to a
default of 10 requests / 10 seconds when rate limiting is enabled
(`RATE_LIMIT_PURCHASE_MAX`, on top of the global limit).

**Response** — the HTTP status and `status` field are derived from the Lua return code:

| Outcome                               | HTTP  | `status`              | Lua code |
| ------------------------------------- | ----- | --------------------- | -------- |
| Newly secured                         | `200` | `PURCHASED`           | `0`      |
| Idempotent repeat (already won)       | `200` | `ALREADY_PURCHASED`   | `1`      |
| Stock exhausted                       | `409` | `SOLD_OUT`            | `-1`     |
| Sale has ended                        | `403` | `SALE_ENDED`          | `-2`     |
| Sale not started                      | `403` | `SALE_NOT_STARTED`    | `-3`     |
| No/expired session                    | `401` | `UNAUTHENTICATED`     | —        |
| Rate limit exceeded                   | `429` | `RATE_LIMITED`        | —        |
| Shed by in-flight cap (load shedding) | `503` | `BUSY`                | —        |
| Sale not seeded / Redis unavailable   | `503` | `SERVICE_UNAVAILABLE` | `-4` / — |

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

Liveness/readiness probe consumed by the containers' Docker `HEALTHCHECK` (which
`docker-compose` gates startup ordering on). Nginx itself does not probe it; the
edge relies on timeouts plus next-upstream retry.

**Response `200`** — `{ "status": "ok" }` when Redis is reachable, otherwise `503`.
