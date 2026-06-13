import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { saleKeys, type SaleKeys } from '@flashsale/shared';
import { OrderStore } from '../src/db.js';
import { hydrateSale } from '../src/hydrate.js';
import { DATABASE_URL, pgReachable, REDIS_URL, redisReachable, spyLogger } from './helpers.js';

// Needs BOTH stores: hydration is exactly the seam between them.
const HAS_INFRA = (await redisReachable()) && (await pgReachable());

describe.skipIf(!HAS_INFRA)('hydrateSale (real Redis + Postgres)', () => {
  let redis: Redis;
  let store: OrderStore;
  // Fresh sale per test: hydration reads ALL of a sale's Postgres rows, so a
  // shared saleId would leak earlier tests' winners into later assertions.
  const runId = randomUUID();
  let saleId: string;
  let k: SaleKeys;
  let testNo = 0;

  beforeAll(async () => {
    redis = new Redis(REDIS_URL);
    store = new OrderStore(DATABASE_URL);
    await store.init();
  });

  beforeEach(() => {
    saleId = `htest-${runId}-${++testNo}`;
    k = saleKeys(saleId);
  });

  afterAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (store as any).pool.query('DELETE FROM orders WHERE sale_id LIKE $1', [
      `htest-${runId}-%`,
    ]);
    for (let i = 1; i <= testNo; i++) {
      const keys = saleKeys(`htest-${runId}-${i}`);
      await redis.del(keys.meta, keys.stock, keys.buyers, keys.stream);
    }
    await store.close();
    await redis.quit();
  });

  const seed = async (totalStock: number): Promise<void> => {
    await redis.hset(k.meta, { saleId, productId: 'p1', totalStock });
    await redis.set(k.stock, totalStock);
  };

  const persist = async (userId: string): Promise<void> => {
    await store.insertOrder({
      reservationId: `${saleId}-${userId}`,
      userId,
      saleId,
      productId: 'p1',
      reservedAtMs: 1_700_000_000_000,
    });
  };

  it('fails closed when the sale is not seeded', async () => {
    await expect(hydrateSale(redis, store, saleId, spyLogger())).rejects.toThrow(/not seeded/);
  });

  it('cold start: rebuilds buyers and stock from the ledger after Redis loses everything', async () => {
    await persist('alice');
    await persist('bob');
    // Redis wiped (crash + lost AOF); only the freshly re-seeded meta exists.
    await seed(10);

    const report = await hydrateSale(redis, store, saleId, spyLogger());

    expect(report).toMatchObject({ persisted: 2, buyersBefore: 0, buyersAfter: 2, stockAfter: 8 });
    expect(await redis.smembers(k.buyers)).toEqual(expect.arrayContaining(['alice', 'bob']));
    expect(await redis.get(k.stock)).toBe('8');
  });

  it('rewind repair: a persisted winner forgotten by Redis is restored, not resold', async () => {
    await seed(10);
    // Redis remembers carol; the rewound second forgot dave — but the consumer
    // had already persisted him before the crash.
    await redis.sadd(k.buyers, 'carol');
    await redis.set(k.stock, 9);
    await persist('carol');
    await persist('dave');

    const log = spyLogger();
    const report = await hydrateSale(redis, store, saleId, log);

    expect(report).toMatchObject({ buyersBefore: 1, buyersAfter: 2, stockAfter: 8 });
    expect(await redis.sismember(k.buyers, 'dave')).toBe(1);
    expect(log.warn).toHaveBeenCalled(); // restoration is surfaced, not silent
  });

  it('normal restart: Postgres buyers ⊆ Redis buyers is a no-op', async () => {
    await seed(10);
    // eve accepted in Redis but not yet persisted (consumer lag) — hydration
    // must not "lose" her unit: SCARD is the authority for stock.
    await redis.sadd(k.buyers, 'carol', 'eve');
    await redis.set(k.stock, 8);
    await persist('carol');

    const log = spyLogger();
    const report = await hydrateSale(redis, store, saleId, log);

    expect(report).toMatchObject({ buyersBefore: 2, buyersAfter: 2, stockAfter: 8 });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalled();
  });

  it('clamps stock at zero and flags an anomaly if the ledger exceeds total stock', async () => {
    await seed(1);
    await persist('alice');
    await persist('bob');

    const log = spyLogger();
    const report = await hydrateSale(redis, store, saleId, log);

    expect(report.stockAfter).toBe(0);
    expect(log.error).toHaveBeenCalled();
  });
});
