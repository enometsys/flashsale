import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import cors from '@fastify/cors';
import { PurchaseResult } from '@flashsale/sdk';
import type { PurchaseRedis } from './redis.js';
import { SaleService, SaleNotSeededError } from './services/saleService.js';
import { registerSaleRoutes } from './routes/sale.js';

export interface BuildAppOptions {
  redis: PurchaseRedis;
  saleId: string;
  adminResetEnabled: boolean;
  logger?: FastifyServerOptions['logger'];
}

export function buildApp(opts: BuildAppOptions): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false });
  const service = new SaleService(opts.redis, opts.saleId);

  app.register(cors, { origin: true });

  // Centralised error handling. The only external dependency on the hot path is
  // Redis, so we fail *closed* (503) on infrastructure errors rather than risk
  // overselling — never the other way around.
  app.setErrorHandler((err, req, reply) => {
    if (err.validation) {
      return reply.code(400).send({ status: PurchaseResult.INVALID_REQUEST });
    }
    if (err instanceof SaleNotSeededError) {
      return reply.code(503).send({ status: PurchaseResult.SERVICE_UNAVAILABLE });
    }
    req.log.error(err);
    return reply.code(503).send({ status: PurchaseResult.SERVICE_UNAVAILABLE });
  });

  app.get('/health', async (_req, reply) => {
    try {
      await opts.redis.ping();
      return { status: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  registerSaleRoutes(app, { service, adminResetEnabled: opts.adminResetEnabled });

  return app;
}
