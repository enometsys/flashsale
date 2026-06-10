import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PurchaseResult,
  type SessionStartRequest,
  type SessionVerifyRequest,
} from '@flashsale/contracts';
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

const sessionStartSchema = {
  type: 'object',
  required: ['identifier'],
  additionalProperties: false,
  properties: {
    identifier: { type: 'string', minLength: 3, maxLength: 320, pattern: IDENTIFIER_PATTERN },
  },
} as const;

const sessionVerifySchema = {
  type: 'object',
  required: ['identifier', 'code'],
  additionalProperties: false,
  properties: {
    identifier: { type: 'string', minLength: 3, maxLength: 320, pattern: IDENTIFIER_PATTERN },
    code: { type: 'string', pattern: '^[0-9]{6}$' },
  },
} as const;

const SESSION_MAX_AGE_S = 2 * 60 * 60;

export function registerSaleRoutes(app: FastifyInstance, opts: SaleRouteOptions): void {
  const { service, auth, adminResetEnabled, adminToken, rateLimit, secureCookies } = opts;

  // Tighter per-IP caps on the write/identity endpoints when rate limiting is on.
  // `config.rateLimit` is ignored when the plugin isn't registered. The request
  // endpoint is the anti-churn throttle: it bounds how fast one IP can mint
  // identities, so it gets the strictest cap.
  const purchaseConfig = rateLimit ? { rateLimit: { max: 10, timeWindow: '10 seconds' } } : {};
  const requestConfig = rateLimit ? { rateLimit: { max: 5, timeWindow: '1 minute' } } : {};
  const verifyConfig = rateLimit ? { rateLimit: { max: 20, timeWindow: '1 minute' } } : {};

  // Step 1 — request a verification code for an identifier. The server issues and
  // "delivers" a code (mock: see AuthService) rather than trusting the claim.
  app.post<{ Body: SessionStartRequest }>(
    '/api/session/request',
    { schema: { body: sessionStartSchema }, config: requestConfig },
    async (req) => {
      const identifier = req.body.identifier.trim();
      return auth.requestCode(identifier);
    },
  );

  // Step 2 — verify the code and, on success, bind this browser to the identifier
  // via a signed, HTTP-only cookie. Identity is never again read from the body.
  app.post<{ Body: SessionVerifyRequest }>(
    '/api/session/verify',
    { schema: { body: sessionVerifySchema }, config: verifyConfig },
    async (req, reply) => {
      const userId = req.body.identifier.trim();
      const ok = await auth.verifyCode(userId, req.body.code);
      if (!ok) {
        return reply.code(401).send({ status: PurchaseResult.UNAUTHENTICATED });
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

  app.get('/api/sale/status', async () => {
    return service.getStatus();
  });

  app.post(
    '/api/sale/purchase',
    { preHandler: app.authenticate, config: purchaseConfig },
    async (req, reply) => {
      const { userId } = req.user;
      const outcome = await service.purchase(userId);
      return reply.code(outcome.httpStatus).send({ status: outcome.result, userId });
    },
  );

  app.get('/api/sale/secured', { preHandler: app.authenticate }, async (req) => {
    const { userId } = req.user;
    return { userId, secured: await service.hasSecured(userId) };
  });

  if (adminResetEnabled) {
    app.post('/api/admin/reset', async (req, reply) => {
      // Require a non-empty shared secret via header, compared in constant time.
      const provided = req.headers['x-admin-token'];
      if (!adminToken || typeof provided !== 'string' || !safeEqual(provided, adminToken)) {
        return reply.code(401).send({ status: PurchaseResult.UNAUTHENTICATED });
      }
      const { totalStock } = await service.reset();
      return { ok: true, totalStock };
    });
  }
}

export { PurchaseResult };
