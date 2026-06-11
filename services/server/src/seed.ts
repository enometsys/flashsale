import type Redis from 'ioredis';
import { saleKeys } from '@flashsale/contracts';
import { isMainModule } from '@flashsale/contracts/node';
import { createRedis } from './redis.js';

export interface SeedConfig {
  saleId: string;
  productId: string;
  totalStock: number;
  startMs: number;
  endMs: number;
}

/**
 * Resolve the sale window from the environment. If `SALE_START` is omitted the
 * sale starts now (i.e. "active immediately"), which is convenient for demos
 * and stress runs. `SALE_END` defaults to start + `SALE_DURATION_MS`.
 */
export function resolveSeedConfig(env: NodeJS.ProcessEnv = process.env): SeedConfig {
  const startMs = env.SALE_START ? Date.parse(env.SALE_START) : Date.now();
  const durationMs = Number(env.SALE_DURATION_MS ?? 3_600_000);
  const endMs = env.SALE_END ? Date.parse(env.SALE_END) : startMs + durationMs;

  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    throw new Error('Invalid SALE_START / SALE_END — must be ISO-8601 datetimes');
  }
  if (endMs <= startMs) {
    throw new Error('SALE_END must be after SALE_START');
  }

  return {
    saleId: env.SALE_ID ?? 'ss-2026',
    productId: env.PRODUCT_ID ?? 'p1',
    totalStock: Number(env.TOTAL_STOCK ?? 1000),
    startMs,
    endMs,
  };
}

/**
 * Seed (or reset) a sale into Redis: write the metadata hash, reset the stock
 * counter, and clear the buyers set and order stream. Idempotent.
 */
export async function seedSale(redis: Redis, cfg: SeedConfig): Promise<void> {
  const k = saleKeys(cfg.saleId);
  await redis
    .multi()
    .del(k.buyers)
    .del(k.stream)
    .hset(k.meta, {
      saleId: cfg.saleId,
      productId: cfg.productId,
      totalStock: cfg.totalStock,
      startMs: cfg.startMs,
      endMs: cfg.endMs,
    })
    .set(k.stock, cfg.totalStock)
    .exec();
}

// CLI entrypoint: `npm run seed`
if (isMainModule(import.meta.url)) {
  const redis = createRedis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  const cfg = resolveSeedConfig();
  seedSale(redis, cfg)
    .then(() => {
      // eslint-disable-next-line no-console
      console.log(
        `Seeded sale "${cfg.saleId}" (${cfg.productId}): stock=${cfg.totalStock}, ` +
          `window ${new Date(cfg.startMs).toISOString()} → ${new Date(cfg.endMs).toISOString()}`,
      );
      return redis.quit();
    })
    .then(() => process.exit(0))
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error('Seed failed:', err);
      process.exit(1);
    });
}
