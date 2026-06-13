import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { saleKeys } from '@flashsale/shared';
import { OrderStore } from '../src/db.js';
import { logReconcileReport, reconcile } from '../src/reconcile.js';
import { DATABASE_URL, pgReachable, REDIS_URL, redisReachable } from './helpers.js';

const SALE_ID = 'rtest';

function fakeRedis(buyers: number) {
  return { scard: vi.fn().mockResolvedValue(buyers) };
}
function fakeStore(persisted: number) {
  return { countOrders: vi.fn().mockResolvedValue(persisted) };
}

describe('reconcile', () => {
  it('reports a clean match when Postgres has caught up', async () => {
    const report = await reconcile(fakeRedis(100), fakeStore(100), SALE_ID);
    expect(report).toEqual({
      saleId: SALE_ID,
      buyers: 100,
      persisted: 100,
      pending: 0,
      anomaly: false,
    });
  });

  it('reports positive pending while the consumer is still draining', async () => {
    const report = await reconcile(fakeRedis(100), fakeStore(80), SALE_ID);
    expect(report.pending).toBe(20);
    expect(report.anomaly).toBe(false);
  });

  it('flags an anomaly when Postgres holds more rows than Redis buyers', async () => {
    const report = await reconcile(fakeRedis(100), fakeStore(101), SALE_ID);
    expect(report.pending).toBe(-1);
    expect(report.anomaly).toBe(true);
  });

  it('reads the buyers set for the given sale', async () => {
    const redis = fakeRedis(5);
    await reconcile(redis, fakeStore(5), SALE_ID);
    expect(redis.scard).toHaveBeenCalledWith(`sale:{${SALE_ID}}:buyers`);
  });
});

describe('logReconcileReport (continuous mode)', () => {
  const report = (over: Partial<import('../src/reconcile.js').ReconcileReport> = {}) => ({
    saleId: SALE_ID,
    buyers: 10,
    persisted: 10,
    pending: 0,
    anomaly: false,
    ...over,
  });
  const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

  it('logs a clean check at info and returns pending for the next tick', () => {
    const l = log();
    expect(logReconcileReport(l, report(), 5)).toBe(0);
    expect(l.info).toHaveBeenCalled();
    expect(l.warn).not.toHaveBeenCalled();
  });

  it('treats first-seen pending as info (drain lag is healthy)', () => {
    const l = log();
    expect(logReconcileReport(l, report({ persisted: 7, pending: 3 }), 0)).toBe(3);
    expect(l.info).toHaveBeenCalled();
    expect(l.warn).not.toHaveBeenCalled();
  });

  it('escalates pending that persists across consecutive checks to warn', () => {
    const l = log();
    logReconcileReport(l, report({ persisted: 7, pending: 3 }), 3);
    expect(l.warn).toHaveBeenCalled();
  });

  it('always logs an anomaly at error', () => {
    const l = log();
    logReconcileReport(l, report({ persisted: 11, pending: -1, anomaly: true }), 0);
    expect(l.error).toHaveBeenCalled();
  });
});

// End-to-end drift simulation against the REAL stores: the fakes above pin the
// arithmetic; this pins that the queries actually read what the system writes.
const HAS_INFRA = (await redisReachable()) && (await pgReachable());

describe.skipIf(!HAS_INFRA)('reconcile drift simulation (real Redis + Postgres)', () => {
  let redis: Redis;
  let store: OrderStore;
  const saleId = `rdrift-${randomUUID()}`;
  const k = saleKeys(saleId);

  beforeAll(async () => {
    redis = new Redis(REDIS_URL);
    store = new OrderStore(DATABASE_URL);
    await store.init();
  });

  afterAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (store as any).pool.query('DELETE FROM orders WHERE sale_id = $1', [saleId]);
    await redis.del(k.meta, k.stock, k.buyers, k.stream);
    await store.close();
    await redis.quit();
  });

  const persist = (userId: string) =>
    store.insertOrder({
      reservationId: `${saleId}-${userId}`,
      userId,
      saleId,
      productId: 'p1',
      reservedAtMs: 1_700_000_000_000,
    });

  it('reports pending while a buyer has not been persisted (consumer lag / loss)', async () => {
    await redis.sadd(k.buyers, 'alice', 'bob');
    await persist('alice');
    const report = await reconcile(redis, store, saleId);
    expect(report).toMatchObject({ buyers: 2, persisted: 1, pending: 1, anomaly: false });
  });

  it('flags an anomaly when the ledger holds an order Redis never recorded', async () => {
    await persist('bob');
    await persist('mallory'); // out-of-band write: not in the buyers set
    const report = await reconcile(redis, store, saleId);
    expect(report.persisted).toBe(3);
    expect(report.anomaly).toBe(true);
  });
});
