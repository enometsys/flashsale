import type { FastifyInstance } from 'fastify';
import { PurchaseResult, type SessionRequest } from '@flashsale/sdk';
import type { RateLimitConfig } from '../env.js';
import type { SaleService } from '../services/saleService.js';

export interface SaleRouteOptions {
  service: SaleService;
  adminResetEnabled: boolean;
  adminToken: string;
  /** When set, purchase/session get a tighter per-IP limit on top of the global. */
  rateLimit?: RateLimitConfig;
  secureCookies: boolean;
}

const sessionBodySchema = {
  type: 'object',
  required: ['userId'],
  additionalProperties: false,
  properties: {
    // Trim-aware: at least one non-space char, capped to email length.
    userId: { type: 'string', minLength: 1, maxLength: 320, pattern: '\\S' },
  },
} as const;

const SESSION_MAX_AGE_S = 2 * 60 * 60;

export function registerSaleRoutes(app: FastifyInstance, opts: SaleRouteOptions): void {
  const { service, adminResetEnabled, adminToken, rateLimit, secureCookies } = opts;

  // Tighter per-IP caps on the two write/identity endpoints when rate limiting
  // is on. `config.rateLimit` is ignored when the plugin isn't registered.
  const purchaseConfig = rateLimit ? { rateLimit: { max: 10, timeWindow: '10 seconds' } } : {};
  const sessionConfig = rateLimit ? { rateLimit: { max: 10, timeWindow: '1 minute' } } : {};

  // Identify: bind this browser session to a self-asserted userId via a signed,
  // HTTP-only cookie. Identity is never again read from the request body.
  app.post<{ Body: SessionRequest }>(
    '/api/session',
    { schema: { body: sessionBodySchema }, config: sessionConfig },
    async (req, reply) => {
      const userId = req.body.userId.trim();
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
      // Constant-ish gate: require a non-empty shared secret via header.
      if (!adminToken || req.headers['x-admin-token'] !== adminToken) {
        return reply.code(401).send({ status: PurchaseResult.UNAUTHENTICATED });
      }
      const { totalStock } = await service.reset();
      return { ok: true, totalStock };
    });
  }
}

export { PurchaseResult };
