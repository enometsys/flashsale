import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrderStore } from '../src/db.js';
import { DATABASE_URL, pgReachable } from './helpers.js';

// Skip (not fail) when no Postgres is reachable (`npm run infra:up`).
const HAS_PG = await pgReachable();

describe.skipIf(!HAS_PG)('OrderStore (real Postgres)', () => {
  let store: OrderStore;
  const saleId = `ctest-${randomUUID()}`;

  beforeAll(async () => {
    store = new OrderStore(DATABASE_URL);
    await store.init();
  });

  afterAll(async () => {
    // best-effort cleanup of this test's rows
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (store as any).pool.query('DELETE FROM orders WHERE sale_id = $1', [saleId]);
    await store.close();
  });

  const order = (rid: string, userId: string) => ({
    reservationId: rid,
    userId,
    saleId,
    productId: 'p1',
    reservedAtMs: 1_700_000_000_000,
  });

  it('inserts a new order', async () => {
    expect(await store.insertOrder(order('r1', 'alice'))).toBe('inserted');
    expect(await store.countOrders(saleId)).toBe(1);
  });

  it('treats a duplicate reservation id as a benign no-op', async () => {
    expect(await store.insertOrder(order('r1', 'alice'))).toBe('duplicate_reservation');
    expect(await store.countOrders(saleId)).toBe(1);
  });

  it('flags a different reservation for an already-winning user (upstream-bug signal)', async () => {
    expect(await store.insertOrder(order('r2', 'alice'))).toBe('duplicate_user');
    expect(await store.countOrders(saleId)).toBe(1);
  });

  it('inserts independent users', async () => {
    expect(await store.insertOrder(order('r3', 'bob'))).toBe('inserted');
    expect(await store.countOrders(saleId)).toBe(2);
  });
});
