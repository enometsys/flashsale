import { hostname } from 'node:os';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '@flashsale/shared';
import { loadConsumerEnv } from './env.js';

describe('loadConsumerEnv', () => {
  it('applies defaults when nothing is set', () => {
    const env = loadConsumerEnv({});
    expect(env).toEqual({
      redisUrl: DEFAULTS.redisUrl,
      databaseUrl: DEFAULTS.databaseUrl,
      saleId: DEFAULTS.saleId,
      group: 'order-writers',
      consumerName: hostname(),
      reclaimIdleMs: 30_000,
      maxDeliveries: 20,
      reconcileIntervalMs: 30_000,
      heartbeatFile: '/tmp/consumer-alive',
      logLevel: 'info',
    });
  });

  it('fails closed on malformed numeric env (a typo must not coerce to NaN)', () => {
    expect(() => loadConsumerEnv({ RECLAIM_IDLE_MS: '3O' })).toThrow(/RECLAIM_IDLE_MS/);
    expect(() => loadConsumerEnv({ MAX_DELIVERIES: 'abc' })).toThrow(/MAX_DELIVERIES/);
    expect(() => loadConsumerEnv({ RECONCILE_INTERVAL_MS: 'x' })).toThrow(/RECONCILE_INTERVAL_MS/);
  });

  it('treats empty strings as unset (compose `${VAR:-}` interpolation)', () => {
    const env = loadConsumerEnv({ RECLAIM_IDLE_MS: '', MAX_DELIVERIES: '', SALE_ID: '' });
    expect(env.reclaimIdleMs).toBe(30_000);
    expect(env.maxDeliveries).toBe(20);
    expect(env.saleId).toBe(DEFAULTS.saleId);
  });

  it('honors explicit overrides', () => {
    const env = loadConsumerEnv({
      REDIS_URL: 'redis://r:6379',
      DATABASE_URL: 'postgres://x/y',
      SALE_ID: 'sale-x',
      CONSUMER_GROUP: 'writers',
      CONSUMER_NAME: 'box-7',
      RECLAIM_IDLE_MS: '5000',
      MAX_DELIVERIES: '3',
      RECONCILE_INTERVAL_MS: '0',
      HEARTBEAT_FILE: '/run/alive',
      LOG_LEVEL: 'debug',
    });
    expect(env).toEqual({
      redisUrl: 'redis://r:6379',
      databaseUrl: 'postgres://x/y',
      saleId: 'sale-x',
      group: 'writers',
      consumerName: 'box-7',
      reclaimIdleMs: 5000,
      maxDeliveries: 3,
      reconcileIntervalMs: 0,
      heartbeatFile: '/run/alive',
      logLevel: 'debug',
    });
  });

  it('defaults the consumer name to the hostname', () => {
    expect(loadConsumerEnv({}).consumerName).toBe(hostname());
    // A blank CONSUMER_NAME falls back too (must not produce an empty name).
    expect(loadConsumerEnv({ CONSUMER_NAME: '  ' }).consumerName).toBe(hostname());
  });
});
