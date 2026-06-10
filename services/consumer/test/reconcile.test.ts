import { describe, expect, it, vi } from 'vitest';
import { reconcile } from '../src/reconcile.js';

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
