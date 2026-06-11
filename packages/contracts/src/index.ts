/**
 * Cross-service contracts shared by the server, consumer, frontend, and tests:
 * the HTTP wire DTOs + status enum (server ↔ web) and the Redis key layout
 * (server ↔ consumer). Keeping them in one package stops the API shape, the
 * status strings, and the Redis key names from drifting apart.
 */

/** Lifecycle of the sale, derived from the current time vs the configured window. */
export type SaleLifecycle = 'upcoming' | 'active' | 'ended';

/**
 * Status strings surfaced to API clients (stable, UI-facing). Purchase outcomes
 * plus the transport-level statuses (auth, rate limiting, load shedding, errors)
 * shared by every endpoint.
 */
export enum ApiStatus {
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

/**
 * Local-dev connection/config defaults shared by the server, consumer, and
 * reconcile CLIs so the strings can't drift across services. Deployments
 * always override these via env (docker-compose sets every one explicitly).
 */
export const DEFAULTS = {
  saleId: 'ss-2026',
  redisUrl: 'redis://localhost:6379',
  databaseUrl: 'postgres://flashsale:flashsale@localhost:5432/flashsale',
} as const;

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

/**
 * Field names of an order entry on the `sale:{id}:orders` stream — the wire
 * contract between the producer (`purchase.lua`, which XADDs them) and the
 * consumer (`toOrder`, which parses them). The Lua script can't import this
 * constant, so the consumer's end-to-end field-contract test is what pins the
 * producer side to these names.
 */
export const STREAM_FIELDS = {
  user: 'user',
  rid: 'rid',
  ts: 'ts',
  product: 'product',
} as const;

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
  status: ApiStatus;
  userId: string;
}

export interface SecuredResponse {
  userId: string;
  secured: boolean;
}
