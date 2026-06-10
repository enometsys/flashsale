import { readFileSync } from 'node:fs';
import Redis, { type RedisOptions } from 'ioredis';

const purchaseLua = readFileSync(new URL('./lua/purchase.lua', import.meta.url), 'utf8');

/**
 * An ioredis client with the atomic `purchase` script attached as a custom
 * command. ioredis handles `EVALSHA` (with an automatic `EVAL` fallback the
 * first time), so the round-trip is a single command in steady state.
 */
export interface PurchaseRedis extends Redis {
  purchase(
    stockKey: string,
    buyersKey: string,
    streamKey: string,
    userId: string,
    nowMs: number,
    startMs: number,
    endMs: number,
    reservationId: string,
    productId: string,
  ): Promise<number>;
}

export function createRedis(url: string, options: RedisOptions = {}): PurchaseRedis {
  const redis = new Redis(url, {
    // Fail fast rather than queueing requests forever when Redis is down — the
    // purchase path is supposed to fail closed (HTTP 503), not hang.
    maxRetriesPerRequest: 2,
    connectTimeout: 3000,
    ...options,
  });

  redis.defineCommand('purchase', { numberOfKeys: 3, lua: purchaseLua });

  return redis as PurchaseRedis;
}
