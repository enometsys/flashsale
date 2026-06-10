/**
 * Shared contract used by the server, consumer, frontend, and tests.
 * Keeping these definitions in one package prevents the API shape, the Lua
 * return codes, and the UI states from drifting apart.
 */

/** Lifecycle of the sale, derived from the current time vs the configured window. */
export type SaleLifecycle = 'upcoming' | 'active' | 'ended';

/**
 * Integer codes returned by the atomic `purchase.lua` script. These are the raw
 * Redis return values; the server translates them into {@link PurchaseResult}.
 */
export const PurchaseLuaCode = {
  SUCCESS: 0,
  ALREADY_PURCHASED: 1,
  SOLD_OUT: -1,
  SALE_ENDED: -2,
  SALE_NOT_STARTED: -3,
  NOT_SEEDED: -4,
} as const;

export type PurchaseLuaCode = (typeof PurchaseLuaCode)[keyof typeof PurchaseLuaCode];

/** Outcome strings surfaced to API clients (stable, UI-facing). */
export enum PurchaseResult {
  PURCHASED = 'PURCHASED',
  ALREADY_PURCHASED = 'ALREADY_PURCHASED',
  SOLD_OUT = 'SOLD_OUT',
  SALE_ENDED = 'SALE_ENDED',
  SALE_NOT_STARTED = 'SALE_NOT_STARTED',
  INVALID_REQUEST = 'INVALID_REQUEST',
  UNAUTHENTICATED = 'UNAUTHENTICATED',
  RATE_LIMITED = 'RATE_LIMITED',
  /** Shed at the door by the in-flight concurrency cap (load shedding). */
  BUSY = 'BUSY',
  SERVICE_UNAVAILABLE = 'SERVICE_UNAVAILABLE',
}

export interface PurchaseOutcome {
  result: PurchaseResult;
  /** HTTP status the server should respond with for this outcome. */
  httpStatus: number;
}

/**
 * Map a raw Lua return code to the client-facing result + HTTP status.
 *
 * `ALREADY_PURCHASED` is intentionally a 2xx: from the user's perspective they
 * already hold the item, so a retried request is a safe, idempotent success.
 * `SOLD_OUT` is 409 Conflict (the resource state prevents the action).
 */
export function mapLuaCode(code: number): PurchaseOutcome {
  switch (code) {
    case PurchaseLuaCode.SUCCESS:
      return { result: PurchaseResult.PURCHASED, httpStatus: 200 };
    case PurchaseLuaCode.ALREADY_PURCHASED:
      return { result: PurchaseResult.ALREADY_PURCHASED, httpStatus: 200 };
    case PurchaseLuaCode.SOLD_OUT:
      return { result: PurchaseResult.SOLD_OUT, httpStatus: 409 };
    case PurchaseLuaCode.SALE_ENDED:
      return { result: PurchaseResult.SALE_ENDED, httpStatus: 403 };
    case PurchaseLuaCode.SALE_NOT_STARTED:
      return { result: PurchaseResult.SALE_NOT_STARTED, httpStatus: 403 };
    case PurchaseLuaCode.NOT_SEEDED:
      // The sale isn't loaded into Redis — fail closed, same as a missing dependency.
      return { result: PurchaseResult.SERVICE_UNAVAILABLE, httpStatus: 503 };
    default:
      // Unknown code — treat as a server-side problem rather than silently
      // reporting success.
      return { result: PurchaseResult.SERVICE_UNAVAILABLE, httpStatus: 503 };
  }
}

// ---- Redis key layout ----

/** Redis key layout for a single sale. */
export interface SaleKeys {
  meta: string;
  stock: string;
  buyers: string;
  stream: string;
}

/**
 * Keys for a sale, all wrapped in a `{saleId}` hash tag so the multi-key Lua
 * script and MULTI/EXEC pipelines land on the same hash slot on Redis Cluster.
 * Shared by the server and the consumer so the stream key can never drift.
 */
export function saleKeys(saleId: string): SaleKeys {
  const tag = `{${saleId}}`;
  return {
    meta: `sale:${tag}:meta`,
    stock: `sale:${tag}:stock`,
    buyers: `sale:${tag}:buyers`,
    stream: `sale:${tag}:orders`,
  };
}

// ---- API DTOs ----

/**
 * Body of `POST /api/session/request` — the identifier (username/email) the user
 * wants to claim. The server issues a short-lived verification code rather than
 * trusting the claim outright, so a single actor can't mint unlimited identities.
 */
export interface SessionStartRequest {
  identifier: string;
}

/**
 * Response to `POST /api/session/request`. `code` is ONLY present when the server
 * is configured to reveal codes (a mock stand-in for out-of-band email/SMS
 * delivery, used in dev/demo); it is never returned when real delivery is wired.
 */
export interface SessionStartResponse {
  identifier: string;
  /** Mock-delivery convenience; absent in production. */
  code?: string;
}

/** Body of `POST /api/session/verify` — the identifier plus the code received. */
export interface SessionVerifyRequest {
  identifier: string;
  code: string;
}

/** Response to a successful `POST /api/session/verify`; the session cookie is set. */
export interface SessionVerifyResponse {
  userId: string;
}

export interface SaleStatusResponse {
  saleId: string;
  productId: string;
  status: SaleLifecycle;
  startTime: string; // ISO-8601
  endTime: string; // ISO-8601
  /** Advisory/display-only remaining stock. The Lua script is the sole authority. */
  remaining: number;
  totalStock: number;
  /** Server clock, so the client can run a trustworthy countdown. */
  serverTime: string; // ISO-8601
}

export interface PurchaseResponse {
  status: PurchaseResult;
  userId: string;
}

export interface SecuredResponse {
  userId: string;
  secured: boolean;
}
