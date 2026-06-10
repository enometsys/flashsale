import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createRedis, type PurchaseRedis } from '../src/redis.js';
import { seedSale, type SeedConfig } from '../src/seed.js';
import { buildApp } from '../src/app.js';
import { saleKeys } from '../src/keys.js';

export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

export interface TestRig {
  redis: PurchaseRedis;
  app: FastifyInstance;
  saleId: string;
  seed: (cfg: Partial<SeedConfig>) => Promise<void>;
  cleanup: () => Promise<void>;
}

/** Spin up an in-process app + Redis client bound to an isolated, random sale id. */
export async function createRig(): Promise<TestRig> {
  const saleId = `test-${randomUUID()}`;
  const redis = createRedis(REDIS_URL);
  const app = buildApp({ redis, saleId, adminResetEnabled: true, logger: false });
  await app.ready();

  const seed = async (cfg: Partial<SeedConfig>): Promise<void> => {
    const now = Date.now();
    await seedSale(redis, {
      saleId,
      productId: 'p1',
      totalStock: 3,
      startMs: now - 1_000,
      endMs: now + 3_600_000,
      ...cfg,
    });
  };

  const cleanup = async (): Promise<void> => {
    const k = saleKeys(saleId);
    await redis.del(k.meta, k.stock, k.buyers, k.stream);
    await app.close();
    await redis.quit();
  };

  return { redis, app, saleId, seed, cleanup };
}
