import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { JsonSchemaToTsProvider } from '@fastify/type-provider-json-schema-to-ts';
import { ApiStatus } from '@flashsale/shared';
import type { RateLimitConfig } from '../env.js';
import type { SaleService } from '../services/sale-service.js';
import type { MetricsHandle } from '../plugins/metrics.js';

/** Constant-time string compare that doesn't leak length via early return. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * One canonical form for an identifier everywhere it becomes identity: the
 * JWT `userId`, the Redis buyers set, the deterministic reservation id, and
 * the Postgres `user_id`. Without lowercasing, `Alice@x.com` and
 * `alice@x.com` are distinct buyers at every dedup layer — one mailbox could
 * buy N items (email domains are case-insensitive per RFC 5321, and local
 * parts are in practice). Plus-aliasing (`alice+1@x.com`) is deliberately
 * out of scope.
 */
function canonicalIdentifier(raw: string): string {
  return raw.trim().toLowerCase();
}

export interface SaleRouteOptions {
  service: SaleService;
  adminResetEnabled: boolean;
  adminToken: string;
  /** When set, purchase/session get a tighter per-IP limit on top of the global. */
  rateLimit?: RateLimitConfig;
  secureCookies: boolean;
  /** Outcome counters for /metrics (optional so route tests can omit it). */
  metrics?: MetricsHandle;
}

// Username or email, bounded to discourage abuse and keep buyer records clean.
const IDENTIFIER_PATTERN = '^[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})?$';

const SESSION_MAX_AGE_S = 2 * 60 * 60;

// Default per-route rate caps (overridable via RATE_LIMIT_*_MAX env; the
// windows are fixed). Documented in docs/api-spec.md.
const DEFAULT_PURCHASE_MAX = 10;
const PURCHASE_WINDOW = '10 seconds';
const DEFAULT_SESSION_MAX = 10;
const IDENTITY_WINDOW = '1 minute';

// ---- Request/response schemas ----
// `as const` so @fastify/type-provider-json-schema-to-ts derives the request
// types, and so every response goes through fast-json-stringify: only declared
// properties are serialized (accidental-disclosure protection) and the route's
// wire shape is pinned next to its handler.

const sessionCreateBody = {
  type: 'object',
  required: ['identifier'],
  additionalProperties: false,
  properties: {
    identifier: { type: 'string', minLength: 3, maxLength: 320, pattern: IDENTIFIER_PATTERN },
  },
} as const;

/** `{ status }` error/outcome envelope shared by 4xx/5xx responses. */
const statusEnvelope = {
  type: 'object',
  required: ['status'],
  additionalProperties: false,
  properties: { status: { type: 'string' } },
} as const;

const sessionResponse = {
  type: 'object',
  required: ['userId'],
  additionalProperties: false,
  properties: { userId: { type: 'string' } },
} as const;

export const saleStatusResponse = {
  type: 'object',
  required: [
    'saleId',
    'productId',
    'status',
    'startTime',
    'endTime',
    'remaining',
    'totalStock',
    'serverTime',
  ],
  additionalProperties: false,
  properties: {
    saleId: { type: 'string' },
    productId: { type: 'string' },
    status: { type: 'string', enum: ['upcoming', 'active', 'ended'] },
    startTime: { type: 'string' },
    endTime: { type: 'string' },
    remaining: { type: 'number' },
    totalStock: { type: 'number' },
    serverTime: { type: 'string' },
  },
} as const;

const purchaseResponse = {
  type: 'object',
  required: ['status', 'userId'],
  additionalProperties: false,
  properties: {
    status: { type: 'string' },
    userId: { type: 'string' },
  },
} as const;

const securedResponse = {
  type: 'object',
  required: ['userId', 'secured'],
  additionalProperties: false,
  properties: {
    userId: { type: 'string' },
    secured: { type: 'boolean' },
  },
} as const;

const okResponse = {
  type: 'object',
  required: ['ok'],
  additionalProperties: false,
  properties: { ok: { type: 'boolean' } },
} as const;

const resetResponse = {
  type: 'object',
  required: ['ok', 'totalStock'],
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    totalStock: { type: 'number' },
  },
} as const;

export function registerSaleRoutes(app: FastifyInstance, opts: SaleRouteOptions): void {
  const { service, adminResetEnabled, adminToken, rateLimit, secureCookies, metrics } = opts;
  const r = app.withTypeProvider<JsonSchemaToTsProvider>();

  // Tighter per-IP caps on the write/identity endpoints when rate limiting is on.
  // `config.rateLimit` is ignored when the plugin isn't registered. The session
  // endpoint is the anti-churn throttle: it bounds how fast one IP can mint
  // identities.
  type RouteRateConfig = { rateLimit?: { max: number; timeWindow: string } };
  const purchaseConfig: RouteRateConfig = rateLimit
    ? {
        rateLimit: {
          max: rateLimit.purchaseMax ?? DEFAULT_PURCHASE_MAX,
          timeWindow: PURCHASE_WINDOW,
        },
      }
    : {};
  const sessionConfig: RouteRateConfig = rateLimit
    ? {
        rateLimit: {
          max: rateLimit.sessionMax ?? DEFAULT_SESSION_MAX,
          timeWindow: IDENTITY_WINDOW,
        },
      }
    : {};

  // Bind this browser to a (canonicalized) identifier via a signed, HTTP-only
  // cookie. Identity is never again read from the body — purchase and secured
  // trust only the cookie. The take-home trusts the claimed identifier; in
  // production an out-of-band verification step (emailed code, magic link)
  // slots in here before the cookie is issued — see docs/architecture.md.
  r.post(
    '/api/session',
    {
      schema: {
        operationId: 'createSession',
        summary: 'Bind this browser to an identifier via a signed HTTP-only cookie',
        tags: ['session'],
        body: sessionCreateBody,
        response: { 200: sessionResponse },
      },
      config: sessionConfig,
    },
    async (req, reply) => {
      const userId = canonicalIdentifier(req.body.identifier);
      const token = await reply.jwtSign({ userId }, { expiresIn: SESSION_MAX_AGE_S });
      reply.setCookie('session', token, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: secureCookies,
        maxAge: SESSION_MAX_AGE_S,
      });
      return { userId };
    },
  );

  // Sessions are stateless JWTs, so "logout" = clearing the cookie; there is no
  // server-side session to revoke. Without this, "use a different identifier"
  // in the UI couldn't actually shed the old identity across reloads.
  r.post(
    '/api/session/logout',
    {
      schema: {
        operationId: 'logout',
        summary: 'Clear the session cookie (sessions are stateless JWTs)',
        tags: ['session'],
        response: { 200: okResponse },
      },
    },
    async (_req, reply) => {
      reply.clearCookie('session', { path: '/' });
      return { ok: true };
    },
  );

  r.get(
    '/api/sale/status',
    {
      schema: {
        operationId: 'getSaleStatus',
        summary: 'Sale lifecycle, window, and advisory remaining stock',
        tags: ['sale'],
        response: { 200: saleStatusResponse },
      },
    },
    async () => {
      return service.getStatus();
    },
  );

  r.post(
    '/api/sale/purchase',
    {
      preHandler: app.authenticate,
      config: purchaseConfig,
      schema: {
        operationId: 'attemptPurchase',
        summary: 'Attempt to purchase one unit (atomic decision; idempotent per user)',
        tags: ['sale'],
        security: [{ sessionCookie: [] }],
        response: {
          200: purchaseResponse,
          403: purchaseResponse,
          409: purchaseResponse,
          503: purchaseResponse,
          401: statusEnvelope,
        },
      },
    },
    async (req, reply) => {
      const { userId } = req.user;
      const outcome = await service.purchase(userId);
      metrics?.purchaseOutcome(outcome.result);
      return reply.code(outcome.httpStatus).send({ status: outcome.result, userId });
    },
  );

  r.get(
    '/api/sale/secured',
    {
      preHandler: app.authenticate,
      schema: {
        operationId: 'getSecured',
        summary: 'Whether the authenticated user has secured an item',
        tags: ['sale'],
        security: [{ sessionCookie: [] }],
        response: { 200: securedResponse, 401: statusEnvelope },
      },
    },
    async (req) => {
      const { userId } = req.user;
      return { userId, secured: await service.hasSecured(userId) };
    },
  );

  if (adminResetEnabled) {
    r.post(
      '/api/admin/reset',
      {
        schema: {
          operationId: 'adminReset',
          summary: 'Reset stock/buyers/stream for repeatable stress runs (X-Admin-Token)',
          tags: ['admin'],
          response: { 200: resetResponse, 401: statusEnvelope },
        },
      },
      async (req, reply) => {
        // Require a non-empty shared secret via header, compared in constant time.
        const provided = req.headers['x-admin-token'];
        if (!adminToken || typeof provided !== 'string' || !safeEqual(provided, adminToken)) {
          // Failed attempts are a brute-force signal — log them, never the token.
          req.log.warn({ event: 'admin_reset_denied', ip: req.ip }, 'admin reset: bad token');
          return reply.code(401).send({ status: ApiStatus.UNAUTHENTICATED });
        }
        const { totalStock, stockBefore } = await service.reset();
        // Audit trail for a state-wiping operation: who (ip/reqId), what was lost.
        req.log.warn(
          { event: 'admin_reset', ip: req.ip, stockBefore, totalStock },
          'admin reset: sale state wiped',
        );
        return { ok: true, totalStock };
      },
    );
  }
}
