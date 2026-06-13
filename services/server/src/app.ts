import { randomUUID } from 'node:crypto';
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
import swagger from '@fastify/swagger';
import underPressure from '@fastify/under-pressure';
import { ApiStatus } from '@flashsale/shared';
import type { PurchaseRedis } from './redis.js';
import type { RateLimitConfig } from './env.js';
import { SaleService, SaleNotSeededError } from './services/sale-service.js';
import { registerSaleRoutes } from './routes/sale.js';
import { registerMetrics } from './plugins/metrics.js';

/** Mirrors the old shedder: a shed response carries `Retry-After: 1`. */
const SHED_RETRY_AFTER_SECONDS = 1;

declare module 'fastify' {
  interface FastifyInstance {
    /** preHandler that 401s unless a valid session cookie is present. */
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
  interface FastifyContextConfig {
    /**
     * Per-route under-pressure override (resolved from `routeOptions.config` at
     * runtime; the plugin doesn't ship this augmentation). A handler that
     * replies nothing and returns undefined admits the request — used to exempt
     * probe routes from shedding.
     */
    pressureHandler?: (
      req: FastifyRequest,
      reply: FastifyReply,
      type: string,
      value: number | undefined,
    ) => Promise<void> | void;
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
  /**
   * Event-loop lag (ms) at which a worker sheds `503 BUSY`. 0/omit disables
   * load shedding entirely (tests; the stress suite drives the loop far past
   * any sane budget on purpose) — compose sets 1000ms in production.
   */
  maxEventLoopDelayMs?: number;
  /** Heap-used ceiling (bytes) at which a worker sheds (0/omit leaves it unbounded). */
  maxHeapUsedBytes?: number;
  /** Marks cookies `Secure` (production behind HTTPS). */
  secureCookies?: boolean;
  /** Per-worker TTL for the status micro-cache; 0/omit disables (tests). */
  statusCacheMs?: number;
  logger?: FastifyServerOptions['logger'];
}

export function buildApp(opts: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ?? false,
    // Honor the edge's request id so one ID stitches the nginx access log, the
    // worker log, and the client's bug report together. Safe to trust: nginx
    // always OVERWRITES X-Request-Id with its own $request_id (a client cannot
    // inject one through the edge), and direct-to-worker traffic only exists in
    // dev/tests. Anything unusable falls back to a fresh UUID.
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && h.length > 0 && h.length <= 64 ? h : randomUUID();
    },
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
  const service = new SaleService(opts.redis, opts.saleId, {
    statusCacheMs: opts.statusCacheMs ?? 0,
  });

  // Prometheus /metrics + outcome counters. Registered on the root instance so
  // (like /health) it binds before the rate limiter and the load shedder load —
  // internal scrapes are never throttled or shed.
  const metrics = registerMetrics(app);

  // Echo the request id so clients (and the edge log) can quote it in reports.
  app.addHook('onRequest', (req, reply, done) => {
    reply.header('x-request-id', req.id);
    done();
  });

  // Security headers. CSP is disabled here because this is a pure JSON API; the
  // SPA's CSP is set at the nginx layer that serves the static bundle.
  app.register(helmet, { contentSecurityPolicy: false });

  const origin = !opts.corsOrigins || opts.corsOrigins.includes('*') ? true : opts.corsOrigins;
  app.register(cors, { origin, credentials: true, methods: ['GET', 'POST'] });

  // OpenAPI generated from the SAME route schemas that validate requests and
  // serialize responses, so the spec cannot drift from the wire behavior.
  // docs/openapi.json is regenerated by print-openapi.ts and diff-gated in CI.
  app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Flash Sale API',
        description:
          'High-throughput flash sale: one product, limited stock, one item per user. ' +
          'Purchase decisions are made atomically in Redis (purchase.lua); outcomes ride ' +
          'in the JSON `status` field even on 4xx.',
        version: '1.0.0',
      },
      tags: [
        { name: 'session', description: 'Cookie-bound identity' },
        { name: 'sale', description: 'Sale status and purchase' },
        { name: 'admin', description: 'Operational endpoints (token-gated, off by default)' },
        { name: 'ops', description: 'Probes' },
      ],
      components: {
        securitySchemes: {
          sessionCookie: {
            type: 'apiKey',
            in: 'cookie',
            name: 'session',
            description: 'Signed JWT session cookie issued by POST /api/session',
          },
        },
      },
    },
  });

  // Child plugin registered after swagger but BEFORE rate-limit: plugins load
  // in registration order, so the probe appears in the OpenAPI spec while the
  // rate limiter's onRoute hook doesn't exist yet when this route binds —
  // health probes (Docker, nginx, CI wait loops) are never throttled.
  app.register((instance, _pluginOpts, done) => {
    instance.get(
      '/health',
      {
        schema: {
          operationId: 'getHealth',
          summary: 'Liveness/readiness probe (pings Redis)',
          tags: ['ops'],
        },
        // Exempt from load shedding: a saturated-but-alive worker must still
        // answer its docker/nginx probes, or pressure cascades into restarts.
        config: { pressureHandler: () => undefined },
      },
      async (_req, reply) => {
        try {
          await opts.redis.ping();
          return { status: 'ok' };
        } catch {
          return reply.code(503).send({ status: 'unavailable' });
        }
      },
    );
    done();
  });

  // Load shedding, only when a budget is configured (0/omit keeps the old
  // MAX_INFLIGHT=0 contract: disabled — the stress suite saturates the event
  // loop by design and must not shed its own setup). under-pressure's
  // onRequest hook applies to every route (registration order does NOT exempt
  // earlier routes — it's an fp plugin); /health and /metrics opt out via a
  // per-route pass-through pressureHandler in their `config`, mirroring the
  // old plugin's probe exemption. A worker over its event-loop-lag/heap budget
  // rejects with 503 BUSY before spending work on auth, rate-limit lookups, or
  // the Redis hot path. The pressureHandler replies directly (BUSY body +
  // Retry-After: 1) and feeds the shed counter; without it under-pressure
  // would emit a generic 503.
  const maxEventLoopDelayMs = opts.maxEventLoopDelayMs ?? 0;
  const maxHeapUsedBytes = opts.maxHeapUsedBytes ?? 0;
  if (maxEventLoopDelayMs > 0 || maxHeapUsedBytes > 0) {
    app.register(underPressure, {
      ...(maxEventLoopDelayMs > 0 ? { maxEventLoopDelay: maxEventLoopDelayMs } : {}),
      ...(maxHeapUsedBytes > 0 ? { maxHeapUsedBytes } : {}),
      retryAfter: SHED_RETRY_AFTER_SECONDS,
      pressureHandler: (_req, reply, type) => {
        metrics.loadShed(type);
        reply
          .header('retry-after', String(SHED_RETRY_AFTER_SECONDS))
          .code(503)
          .send({ status: ApiStatus.BUSY });
      },
    });
  }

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

  // Register the sale routes inside a child plugin so they load *after* the
  // rate-limit plugin above. @fastify/rate-limit attaches per-route limits via an
  // `onRoute` hook, which only fires for routes registered after it finishes
  // loading; routes added synchronously to the root would silently miss it (the
  // global limit and the per-route caps would never apply).
  app.register((instance, _pluginOpts, done) => {
    registerSaleRoutes(instance, {
      service,
      adminResetEnabled: opts.adminResetEnabled,
      adminToken: opts.adminToken ?? '',
      rateLimit: opts.rateLimit || undefined,
      secureCookies: opts.secureCookies ?? false,
      metrics,
    });
    done();
  });

  return app;
}
