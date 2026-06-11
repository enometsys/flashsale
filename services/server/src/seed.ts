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
  // Empty strings count as unset: compose interpolates `${SALE_START:-}` to ''
  // when the variable is absent, and Number('') would silently coerce to 0.
  const startMs = env.SALE_START ? Date.parse(env.SALE_START) : Date.now();
  const durationMs = Number(env.SALE_DURATION_MS || 3_600_000);
  const endMs = env.SALE_END ? Date.parse(env.SALE_END) : startMs + durationMs;

  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    throw new Error('Invalid SALE_START / SALE_END — must be ISO-8601 datetimes');
  }
  if (endMs <= startMs) {
    throw new Error('SALE_END must be after SALE_START');
  }
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error(`SALE_DURATION_MS must be a positive number, got "${env.SALE_DURATION_MS}"`);
  }

  // Fail closed: a typo'd TOTAL_STOCK would otherwise seed "NaN" into the stock
  // key, and every subsequent DECR (and therefore every purchase) would error.
  const totalStock = Number(env.TOTAL_STOCK || 1000);
  if (!Number.isInteger(totalStock) || totalStock < 0) {
    throw new Error(`TOTAL_STOCK must be a non-negative integer, got "${env.TOTAL_STOCK}"`);
  }

  return {
    saleId: env.SALE_ID ?? 'ss-2026',
    productId: env.PRODUCT_ID ?? 'p1',
    totalStock,
    startMs,
    endMs,
  };
}

export interface SeedOptions {
  /** Overwrite a live (not-yet-ended) sale. Without it, a live sale is left untouched. */
  force?: boolean;
  /** Warning sink for destructive-edge reporting (defaults to console). */
  warn?: (msg: string) => void;
}

/**
 * Seed (or reset) a sale into Redis: write the metadata hash, reset the stock
 * counter, and clear the buyers set and order stream.
 *
 * Re-running the one-shot seed container (`docker compose up -d` restarts it on
 * every up) must NOT wipe a sale that is still live — that would let every
 * winner buy again and destroy the stream (and its consumer group's pending
 * entries) out from under the consumers. So unless `force` is set, an existing
 * sale whose window has not ended is left untouched and `'skipped'` is
 * returned. Ended sales are reseeded freely.
 */
export async function seedSale(
  redis: Redis,
  cfg: SeedConfig,
  opts: SeedOptions = {},
): Promise<'seeded' | 'skipped'> {
  const k = saleKeys(cfg.saleId);
  // eslint-disable-next-line no-console
  const warn = opts.warn ?? ((msg: string) => console.warn(msg));

  if (!opts.force) {
    const existing = await redis.hget(k.meta, 'endMs');
    if (existing !== null && Date.now() < Number(existing)) {
      return 'skipped';
    }
  }

  // Deleting the stream destroys its consumer group, including entries that
  // were delivered but not yet acknowledged — surface that before doing it.
  const pending = await pendingEntries(redis, k.stream);
  if (pending > 0) {
    warn(
      `seed: stream ${k.stream} has ${pending} delivered-but-unacked entries; ` +
        'deleting it now loses them before persistence',
    );
  }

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
  return 'seeded';
}

/** Total pending (delivered, unacked) entries across all of the stream's groups. */
async function pendingEntries(redis: Redis, stream: string): Promise<number> {
  try {
    const groups = (await redis.xinfo('GROUPS', stream)) as unknown[][];
    let pending = 0;
    for (const group of groups) {
      // XINFO GROUPS replies with flat [field, value, ...] pairs per group.
      for (let i = 0; i < group.length - 1; i += 2) {
        if (group[i] === 'pending') pending += Number(group[i + 1]);
      }
    }
    return pending;
  } catch {
    return 0; // stream doesn't exist yet — nothing to lose
  }
}

// CLI entrypoint: `npm run seed`. FORCE_SEED=true overwrites a live sale.
if (isMainModule(import.meta.url)) {
  const redis = createRedis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  const cfg = resolveSeedConfig();
  const force = (process.env.FORCE_SEED ?? '').toLowerCase() === 'true';
  seedSale(redis, cfg, { force })
    .then((outcome) => {
      // eslint-disable-next-line no-console
      console.log(
        outcome === 'skipped'
          ? `Sale "${cfg.saleId}" is still live — skipping seed (set FORCE_SEED=true to overwrite)`
          : `Seeded sale "${cfg.saleId}" (${cfg.productId}): stock=${cfg.totalStock}, ` +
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
