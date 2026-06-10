import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRig, type TestRig } from '../helpers.js';
import { saleKeys } from '../../src/keys.js';

/**
 * Deterministic correctness-under-contention proof. Unlike a throughput test,
 * this asserts exact invariants: with stock = N and far more concurrent buyers,
 * exactly N succeed, nobody buys twice, and the durable stream holds exactly N
 * orders. The whole point of the Lua script is that these hold under any
 * interleaving.
 */
describe('stress: concurrency invariants', () => {
  let rig: TestRig;

  beforeAll(async () => {
    rig = await createRig();
  });

  afterAll(async () => {
    await rig.cleanup();
  });

  it('admits exactly `stock` winners under a thundering herd of unique users', async () => {
    const STOCK = 100;
    const USERS = 5_000;
    await rig.seed({ totalStock: STOCK });

    const responses = await Promise.all(
      Array.from({ length: USERS }, (_, i) =>
        rig.app.inject({
          method: 'POST',
          url: '/api/sale/purchase',
          payload: { userId: `user-${i}` },
        }),
      ),
    );

    const statuses = responses.map((r) => r.json().status as string);
    const purchased = statuses.filter((s) => s === 'PURCHASED').length;
    const soldOut = statuses.filter((s) => s === 'SOLD_OUT').length;

    // No overselling, no underselling.
    expect(purchased).toBe(STOCK);
    expect(soldOut).toBe(USERS - STOCK);

    const k = saleKeys(rig.saleId);
    expect(Number(await rig.redis.get(k.stock))).toBe(0);
    // Exactly STOCK distinct buyers recorded...
    expect(await rig.redis.scard(k.buyers)).toBe(STOCK);
    // ...and exactly STOCK durable orders enqueued for persistence.
    expect(await rig.redis.xlen(k.stream)).toBe(STOCK);
  });

  it('lets a single user win at most once despite 1,000 concurrent attempts', async () => {
    const STOCK = 100;
    await rig.seed({ totalStock: STOCK });

    const responses = await Promise.all(
      Array.from({ length: 1_000 }, () =>
        rig.app.inject({
          method: 'POST',
          url: '/api/sale/purchase',
          payload: { userId: 'solo' },
        }),
      ),
    );

    const statuses = responses.map((r) => r.json().status as string);
    const purchased = statuses.filter((s) => s === 'PURCHASED').length;
    const already = statuses.filter((s) => s === 'ALREADY_PURCHASED').length;

    expect(purchased).toBe(1);
    expect(purchased + already).toBe(1_000);

    const k = saleKeys(rig.saleId);
    // Exactly one unit consumed.
    expect(Number(await rig.redis.get(k.stock))).toBe(STOCK - 1);
    expect(await rig.redis.scard(k.buyers)).toBe(1);
  });
});
