import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PurchaseResult } from '@flashsale/contracts';

/**
 * In-flight load shedding (admission control).
 *
 * Caps how many requests a single API worker will process concurrently. Once the
 * cap is reached, further requests are rejected immediately with `503 BUSY`
 * before touching auth, Redis, or the Lua hot path — protecting the event loop
 * and Redis from a thundering herd. This complements the per-IP rate limiter:
 * the limiter bounds each client's *rate*, this bounds the worker's total
 * *concurrency* (the thing that actually saturates the process).
 *
 * `maxInflight <= 0` disables it (tests and dev run with it off).
 */
export function registerLoadShedding(app: FastifyInstance, maxInflight: number): void {
  if (maxInflight <= 0) return;

  let inflight = 0;
  // Track which requests we counted so we decrement exactly once, even on error
  // or aborted-connection paths.
  const admitted = new WeakSet<FastifyRequest>();

  const release = (req: FastifyRequest): void => {
    if (admitted.has(req)) {
      admitted.delete(req);
      inflight--;
    }
  };

  app.addHook('onRequest', async (req, reply) => {
    // Never shed health checks — a flapping container is worse than the load.
    if (req.url === '/health') return;
    if (inflight >= maxInflight) {
      reply.header('retry-after', '1').code(503);
      return reply.send({ status: PurchaseResult.BUSY });
    }
    inflight++;
    admitted.add(req);
  });

  app.addHook('onResponse', async (req) => release(req));
  app.addHook('onRequestAbort', async (req) => release(req));
}
