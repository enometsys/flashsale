import { hostname } from 'node:os';
import { DEFAULTS } from '@flashsale/contracts';

/**
 * Centralised environment parsing for the consumer and its CLIs (reconcile,
 * replay-dlq) — the consumer-side mirror of the server's `loadServerEnv`.
 * Everything downstream takes this object (or a context built from it), so
 * tests inject config instead of mutating `process.env` before import.
 */
export interface ConsumerEnv {
  redisUrl: string;
  databaseUrl: string;
  saleId: string;
  /** Consumer-group name on the orders stream. */
  group: string;
  /** This instance's name within the group (defaults to the hostname). */
  consumerName: string;
  /** Pending entries idle for at least this long are eligible for reclaim. */
  reclaimIdleMs: number;
  /**
   * After this many failed deliveries an entry is considered poison and
   * dead-lettered. Deliberately generous: every reclaim cycle (by ANY replica)
   * bumps the counter, so a short Postgres outage must not be able to walk
   * valid orders over the threshold. Genuine poison still converges — and
   * permanent-class DB errors are dead-lettered immediately regardless.
   */
  maxDeliveries: number;
  /** Touched once per loop; a Docker HEALTHCHECK fails it stale (wedged loop). */
  heartbeatFile: string;
  logLevel: string;
}

/** Parse a numeric env var, failing CLOSED on garbage (see server env.ts). */
function num(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${name} must be a number, got "${value}"`);
  }
  return parsed;
}

export function loadConsumerEnv(env: NodeJS.ProcessEnv = process.env): ConsumerEnv {
  return {
    redisUrl: env.REDIS_URL || DEFAULTS.redisUrl,
    databaseUrl: env.DATABASE_URL || DEFAULTS.databaseUrl,
    saleId: env.SALE_ID || DEFAULTS.saleId,
    group: env.CONSUMER_GROUP || 'order-writers',
    consumerName: env.CONSUMER_NAME || hostname(),
    reclaimIdleMs: num('RECLAIM_IDLE_MS', env.RECLAIM_IDLE_MS, 30_000),
    maxDeliveries: num('MAX_DELIVERIES', env.MAX_DELIVERIES, 20),
    heartbeatFile: env.HEARTBEAT_FILE || '/tmp/consumer-alive',
    logLevel: env.LOG_LEVEL || 'info',
  };
}
