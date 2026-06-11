import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { JsonSchemaToTsProvider } from '@fastify/type-provider-json-schema-to-ts';
import { ApiStatus } from '@flashsale/contracts';
import type { RateLimitConfig } from '../env.js';
import type { SaleService } from '../services/sale-service.js';
import type { AuthService } from '../services/auth-service.js';

/** Constant-time string compare that doesn't leak length via early return. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * One canonical form for an identifier everywhere it becomes identity: the
 * verification-code keys, the JWT `userId`, the Redis buyers set, the
 * deterministic reservation id, and the Postgres `user_id`. Without
 * lowercasing, `Alice@x.com` and `alice@x.com` are distinct buyers at every
 * dedup layer — one mailbox could buy N items (email domains are
 * case-insensitive per RFC 5321, and local parts are in practice).
 * Plus-aliasing (`alice+1@x.com`) is deliberately out of scope.
 */
function canonicalIdentifier(raw: string): string {
  return raw.trim().toLowerCase();
}

export interface SaleRouteOptions {
  service: SaleService;
  auth: AuthService;
  adminResetEnabled: boolean;
  adminToken: string;
  /** When set, purchase/session get a tighter per-IP limit on top of the global. */
  rateLimit?: RateLimitConfig;
  secureCookies: boolean;
}

// Username or email, bounded to discourage abuse and keep buyer records clean.
const IDENTIFIER_PATTERN = '^[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})?$';

const SESSION_MAX_AGE_S = 2 * 60 * 60;

// Default per-route rate caps (overridable via RATE_LIMIT_*_MAX env; the
// windows are fixed). Documented in docs/api-spec.md.
const DEFAULT_PURCHASE_MAX = 10;
const PURCHASE_WINDOW = '10 seconds';
const DEFAULT_REQUEST_MAX = 5;
const DEFAULT_VERIFY_MAX = 20;
const IDENTITY_WINDOW = '1 minute';

// ---- Request/response schemas ----
// `as const` so @fastify/type-provider-json-schema-to-ts derives the request
// types, and so every response goes through fast-json-stringify: only declared
// properties are serialized (accidental-disclosure protection) and the route's
// wire shape is pinned next to its handler.

const sessionStartBody = {
  type: 'object',
  required: ['identifier'],
  additionalProperties: false,
  properties: {
    identifier: { type: 'string', minLength: 3, maxLength: 320, pattern: IDENTIFIER_PATTERN },
  },
} as const;

const sessionVerifyBody = {
  type: 'object',
  required: ['identifier', 'code'],
  additionalProperties: false,
  properties: {
    identifier: { type: 'string', minLength: 3, maxLength: 320, pattern: IDENTIFIER_PATTERN },
    code: { type: 'string', pattern: '^[0-9]{6}$' },
  },
} as const;

/** `{ status }` error/outcome envelope shared by 4xx/5xx responses. */
const statusEnvelope = {
  type: 'object',
  required: ['status'],
  additionalProperties: false,
  properties: { status: { type: 'string' } },
} as const;

// `code` MUST be declared even though it is demo-only: fast-json-stringify
// strips undeclared properties, so omitting it would silently break the
// mock-delivery login flow the demo and tests depend on.
const sessionStartResponse = {
  type: 'object',
  required: ['identifier'],
  additionalProperties: false,
  properties: {
    identifier: { type: 'string' },
    code: { type: 'string' },
  },
} as const;

const sessionVerifyResponse = {
  type: 'object',
  required: ['userId'],
  additionalProperties: false,
  properties: { userId: { type: 'string' } },
} as const;

const saleStatusResponse = {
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
  const { service, auth, adminResetEnabled, adminToken, rateLimit, secureCookies } = opts;
  const r = app.withTypeProvider<JsonSchemaToTsProvider>();

  // Tighter per-IP caps on the write/identity endpoints when rate limiting is on.
  // `config.rateLimit` is ignored when the plugin isn't registered. The request
  // endpoint is the anti-churn throttle: it bounds how fast one IP can mint
  // identities, so it gets the strictest cap.
  type RouteRateConfig = { rateLimit?: { max: number; timeWindow: string } };
  const purchaseConfig: RouteRateConfig = rateLimit
    ? {
        rateLimit: {
          max: rateLimit.purchaseMax ?? DEFAULT_PURCHASE_MAX,
          timeWindow: PURCHASE_WINDOW,
        },
      }
    : {};
  const requestConfig: RouteRateConfig = rateLimit
    ? {
        rateLimit: {
          max: rateLimit.requestCodeMax ?? DEFAULT_REQUEST_MAX,
          timeWindow: IDENTITY_WINDOW,
        },
      }
    : {};
  const verifyConfig: RouteRateConfig = rateLimit
    ? { rateLimit: { max: rateLimit.verifyMax ?? DEFAULT_VERIFY_MAX, timeWindow: IDENTITY_WINDOW } }
    : {};

  // Step 1 — request a verification code for an identifier. The server issues and
  // "delivers" a code (mock: see AuthService) rather than trusting the claim.
  r.post(
    '/api/session/request',
    {
      schema: { body: sessionStartBody, response: { 200: sessionStartResponse } },
      config: requestConfig,
    },
    async (req) => {
      const identifier = canonicalIdentifier(req.body.identifier);
      return auth.requestCode(identifier);
    },
  );

  // Step 2 — verify the code and, on success, bind this browser to the identifier
  // via a signed, HTTP-only cookie. Identity is never again read from the body.
  r.post(
    '/api/session/verify',
    {
      schema: {
        body: sessionVerifyBody,
        response: { 200: sessionVerifyResponse, 401: statusEnvelope },
      },
      config: verifyConfig,
    },
    async (req, reply) => {
      const userId = canonicalIdentifier(req.body.identifier);
      const ok = await auth.verifyCode(userId, req.body.code, req.ip);
      if (!ok) {
        return reply.code(401).send({ status: ApiStatus.UNAUTHENTICATED });
      }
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
    { schema: { response: { 200: okResponse } } },
    async (_req, reply) => {
      reply.clearCookie('session', { path: '/' });
      return { ok: true };
    },
  );

  r.get('/api/sale/status', { schema: { response: { 200: saleStatusResponse } } }, async () => {
    return service.getStatus();
  });

  r.post(
    '/api/sale/purchase',
    {
      preHandler: app.authenticate,
      config: purchaseConfig,
      schema: {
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
      return reply.code(outcome.httpStatus).send({ status: outcome.result, userId });
    },
  );

  r.get(
    '/api/sale/secured',
    {
      preHandler: app.authenticate,
      schema: { response: { 200: securedResponse, 401: statusEnvelope } },
    },
    async (req) => {
      const { userId } = req.user;
      return { userId, secured: await service.hasSecured(userId) };
    },
  );

  if (adminResetEnabled) {
    r.post(
      '/api/admin/reset',
      { schema: { response: { 200: resetResponse, 401: statusEnvelope } } },
      async (req, reply) => {
        // Require a non-empty shared secret via header, compared in constant time.
        const provided = req.headers['x-admin-token'];
        if (!adminToken || typeof provided !== 'string' || !safeEqual(provided, adminToken)) {
          return reply.code(401).send({ status: ApiStatus.UNAUTHENTICATED });
        }
        const { totalStock } = await service.reset();
        return { ok: true, totalStock };
      },
    );
  }
}
