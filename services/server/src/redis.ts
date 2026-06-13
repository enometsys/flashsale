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
    metaKey: string,
    userId: string,
    reservationId: string,
  ): Promise<number>;
}

export function createRedis(url: string, options: RedisOptions = {}): PurchaseRedis {
  const redis = new Redis(url, {
    // Fail fast rather than queueing requests forever when Redis is down — the
    // purchase path is supposed to fail closed (HTTP 503), not hang.
    maxRetriesPerRequest: 2,
    connectTimeout: 3000,
    // Bound every command, not just the connect: a Redis that accepts the
    // connection but stalls mid-command must fail closed (503) instead of
    // holding requests (and the in-flight cap) open. Do NOT copy this to the
    // consumer's client — its XREADGROUP blocks for 5s by design, so a 2s
    // command timeout there would kill every idle read cycle.
    commandTimeout: 2000,
    ...options,
  });

  redis.defineCommand('purchase', { numberOfKeys: 4, lua: purchaseLua });

  return redis as PurchaseRedis;
}
