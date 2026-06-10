import type { FastifyInstance } from 'fastify';
import { PurchaseResult, type PurchaseRequest } from '@flashsale/sdk';
import type { SaleService } from '../services/saleService.js';

export interface SaleRouteOptions {
  service: SaleService;
  adminResetEnabled: boolean;
}

const purchaseBodySchema = {
  type: 'object',
  required: ['userId'],
  additionalProperties: false,
  properties: {
    userId: { type: 'string', minLength: 1, maxLength: 320 },
  },
} as const;

const securedQuerySchema = {
  type: 'object',
  required: ['userId'],
  properties: {
    userId: { type: 'string', minLength: 1, maxLength: 320 },
  },
} as const;

export function registerSaleRoutes(app: FastifyInstance, opts: SaleRouteOptions): void {
  const { service, adminResetEnabled } = opts;

  app.get('/api/sale/status', async () => {
    return service.getStatus();
  });

  app.post<{ Body: PurchaseRequest }>(
    '/api/sale/purchase',
    { schema: { body: purchaseBodySchema } },
    async (req, reply) => {
      const { userId } = req.body;
      const outcome = await service.purchase(userId);
      return reply.code(outcome.httpStatus).send({ status: outcome.result, userId });
    },
  );

  app.get<{ Querystring: { userId: string } }>(
    '/api/sale/secured',
    { schema: { querystring: securedQuerySchema } },
    async (req) => {
      const { userId } = req.query;
      return { userId, secured: await service.hasSecured(userId) };
    },
  );

  if (adminResetEnabled) {
    app.post('/api/admin/reset', async () => {
      const { totalStock } = await service.reset();
      return { ok: true, totalStock };
    });
  }
}

export { PurchaseResult };
