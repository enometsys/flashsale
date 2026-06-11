import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import cookie from '@fastify/cookie';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import { ApiStatus } from '@flashsale/contracts';
import type { PurchaseRedis } from './redis.js';
import type { RateLimitConfig } from './env.js';
import { SaleService, SaleNotSeededError } from './services/sale-service.js';
import { AuthService } from './services/auth-service.js';
import { registerSaleRoutes } from './routes/sale.js';
import { registerLoadShedding } from './plugins/load-shed.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** preHandler that 401s unless a valid session cookie is present. */
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { userId: string };
    user: { userId: string };
  }
}

export interface BuildAppOptions {
  redis: PurchaseRedis;
  saleId: string;
  adminResetEnabled: boolean;
  adminToken?: string;
  sessionSecret: string;
  /** CORS allowlist; omit (or include '*') to reflect any origin (dev/tests). */
  corsOrigins?: string[];
  /**
   * Proxy hops to trust for client-IP derivation. Prefer a hop *count* (e.g. `1`
   * for a single edge proxy) — it is spoof-safe, unlike `true`.
   */
  trustProxy?: boolean | number;
  /** Per-IP rate limit, or `false`/omit to disable. */
  rateLimit?: RateLimitConfig | false;
  /** Max concurrent in-flight requests per worker before shedding (`<=0`/omit disables). */
  maxInflight?: number;
  /** Marks cookies `Secure` (production behind HTTPS). */
  secureCookies?: boolean;
  /** Reveal verification codes to the client (mock delivery; dev/tests only). */
  authRevealCodes?: boolean;
  logger?: FastifyServerOptions['logger'];
}

export function buildApp(opts: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? false,
    // Behind nginx, trust a fixed number of proxy hops so the *real* client IP
    // (not nginx's, and not a client-spoofed `X-Forwarded-For`) is used for rate
    // limiting and logging. A hop count is spoof-safe; `true` is not.
    trustProxy: opts.trustProxy ?? false,
    // On shutdown, let in-flight requests finish but close *idle* keep-alive
    // connections immediately, so a rolling deploy drains cleanly instead of
    // hanging on idle sockets (or 503-ing a request whose purchase already
    // committed in Redis).
    forceCloseConnections: 'idle',
  });
  const service = new SaleService(opts.redis, opts.saleId);
  const auth = new AuthService(opts.redis, opts.authRevealCodes ?? false, app.log);

  // Load shedding first, so an over-capacity worker rejects with 503 BUSY before
  // spending any work on auth, rate-limit lookups, or the Redis hot path.
  registerLoadShedding(app, opts.maxInflight ?? 0);

  // Security headers. CSP is disabled here because this is a pure JSON API; the
  // SPA's CSP is set at the nginx layer that serves the static bundle.
  app.register(helmet, { contentSecurityPolicy: false });

  const origin = !opts.corsOrigins || opts.corsOrigins.includes('*') ? true : opts.corsOrigins;
  app.register(cors, { origin, credentials: true, methods: ['GET', 'POST'] });

  app.register(cookie);
  app.register(jwt, {
    secret: opts.sessionSecret,
    cookie: { cookieName: 'session', signed: false },
  });

  if (opts.rateLimit) {
    app.register(rateLimit, {
      global: true,
      max: opts.rateLimit.max,
      timeWindow: opts.rateLimit.timeWindow,
      // Hold the limit across replicas via the shared Redis. Fail-open on a store
      // error so a Redis blip can't take down the whole API (overselling is still
      // prevented by the Lua script regardless).
      redis: opts.redis,
      skipOnError: true,
    });
  }

  app.decorate('authenticate', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      await req.jwtVerify();
    } catch {
      return reply.code(401).send({ status: ApiStatus.UNAUTHENTICATED });
    }
  });

  // Centralised error handling. The only external dependency on the hot path is
  // Redis, so we fail *closed* (503) on infrastructure errors rather than risk
  // overselling — never the other way around. Client mistakes keep their 4xx
  // (e.g. Fastify's 400 for malformed JSON): masking them as 503 would pollute
  // 5xx metrics and contradict the documented contract.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err.statusCode === 429) {
      return reply.code(429).send({ status: ApiStatus.RATE_LIMITED });
    }
    if (err.validation) {
      return reply.code(400).send({ status: ApiStatus.INVALID_REQUEST });
    }
    if (err instanceof SaleNotSeededError) {
      return reply.code(503).send({ status: ApiStatus.SERVICE_UNAVAILABLE });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ status: ApiStatus.INVALID_REQUEST });
    }
    req.log.error(err);
    return reply.code(503).send({ status: ApiStatus.SERVICE_UNAVAILABLE });
  });

  app.get('/health', async (_req, reply) => {
    try {
      await opts.redis.ping();
      return { status: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  // Register the sale routes inside a child plugin so they load *after* the
  // rate-limit plugin above. @fastify/rate-limit attaches per-route limits via an
  // `onRoute` hook, which only fires for routes registered after it finishes
  // loading; routes added synchronously to the root would silently miss it (the
  // global limit and the per-route caps would never apply).
  app.register((instance, _pluginOpts, done) => {
    registerSaleRoutes(instance, {
      service,
      auth,
      adminResetEnabled: opts.adminResetEnabled,
      adminToken: opts.adminToken ?? '',
      rateLimit: opts.rateLimit || undefined,
      secureCookies: opts.secureCookies ?? false,
    });
    done();
  });

  return app;
}
