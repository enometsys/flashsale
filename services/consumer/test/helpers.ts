import Redis from 'ioredis';
import pg from 'pg';
import { vi } from 'vitest';
import { loadConsumerEnv, type ConsumerEnv } from '../src/env.js';
import type { ConsumerLogger } from '../src/logger.js';

export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://flashsale:flashsale@localhost:5432/flashsale';

/**
 * Probe Redis once.  Outside CI: returns false so suites silently skip when a
 * contributor has no infra running.  Inside CI (process.env.CI is set): throws
 * so the suite fails loudly — integration infra is required in CI.
 */
export async function redisReachable(): Promise<boolean> {
  const probe = new Redis(REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
  try {
    await probe.ping();
    return true;
  } catch (err) {
    if (process.env.CI) {
      throw new Error(
        `Redis is required for integration tests in CI but is not reachable at ${REDIS_URL}: ${String(err)}`,
      );
    }
    return false;
  } finally {
    await probe.quit().catch(() => {});
  }
}

/**
 * Probe Postgres once.  Outside CI: returns false so suites silently skip when
 * a contributor has no infra running.  Inside CI (process.env.CI is set):
 * throws so the suite fails loudly — integration infra is required in CI.
 */
export async function pgReachable(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch (err) {
    if (process.env.CI) {
      throw new Error(
        `Postgres is required for integration tests in CI but is not reachable at ${DATABASE_URL}: ${String(err)}`,
      );
    }
    return false;
  } finally {
    await pool.end().catch(() => {});
  }
}

/** Consumer env bound to an isolated sale, reclaim-eager for fast tests. */
export function testEnv(saleId: string, over: Partial<ConsumerEnv> = {}): ConsumerEnv {
  return {
    ...loadConsumerEnv({ SALE_ID: saleId, RECLAIM_IDLE_MS: '0', CONSUMER_NAME: 'test-consumer' }),
    ...over,
  };
}

/** A logger whose levels are spies, so tests can assert WHAT was logged at WHICH level. */
export function spyLogger() {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  // The spies accept any call shape at runtime; the cast satisfies pino's
  // overloaded LogFn signatures while keeping `.mock` access for assertions.
  return log as typeof log & ConsumerLogger;
}
