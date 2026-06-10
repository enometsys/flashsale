import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';

// Bind the module to an isolated sale id BEFORE importing it (the stream/group
// keys are derived from SALE_ID at module load).
const SALE_ID = `ctest-${randomUUID()}`;
process.env.SALE_ID = SALE_ID;
// Reclaim entries that have been pending for any time at all, so the test
// doesn't have to wait out the 30s production idle window.
process.env.RECLAIM_IDLE_MS = '0';
const { parseFields, toOrder, processEntries, reclaimStalled, ensureGroup, STREAM, DLQ, GROUP } =
  await import('../src/index.js');

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

describe('parseFields / toOrder', () => {
  it('parses flat field arrays into objects', () => {
    expect(parseFields(['user', 'alice', 'rid', 'r1'])).toEqual({ user: 'alice', rid: 'r1' });
  });

  it('maps a well-formed entry to an order', () => {
    const order = toOrder(['user', 'alice', 'rid', 'r1', 'ts', '1700000000000', 'product', 'p1']);
    expect(order).toMatchObject({
      userId: 'alice',
      reservationId: 'r1',
      productId: 'p1',
      saleId: SALE_ID,
      reservedAtMs: 1_700_000_000_000,
    });
  });

  it('returns null for a malformed entry (missing rid)', () => {
    expect(toOrder(['user', 'alice'])).toBeNull();
  });
});

describe('processEntries (real Redis stream)', () => {
  let redis: Redis;

  beforeAll(async () => {
    redis = new Redis(REDIS_URL);
    await redis.del(STREAM, DLQ);
    await ensureGroup(redis);
  });

  afterAll(async () => {
    await redis.del(STREAM, DLQ);
    await redis.quit();
  });

  it('persists a valid entry, dead-letters a malformed one, and acks both', async () => {
    await redis.xadd(STREAM, '*', 'user', 'alice', 'rid', 'r1', 'ts', '123', 'product', 'p1');
    await redis.xadd(STREAM, '*', 'user', 'bob'); // malformed: no rid

    const res = (await redis.xreadgroup(
      'GROUP',
      GROUP,
      'c1',
      'COUNT',
      10,
      'STREAMS',
      STREAM,
      '>',
    )) as [string, [string, string[]][]][];
    const entries = res[0][1];
    expect(entries.length).toBe(2);

    const store = { insertOrder: vi.fn().mockResolvedValue('inserted') };
    await processEntries(store as never, redis, entries);

    // Valid entry persisted...
    expect(store.insertOrder).toHaveBeenCalledTimes(1);
    expect(store.insertOrder.mock.calls[0][0]).toMatchObject({
      userId: 'alice',
      reservationId: 'r1',
    });
    // ...malformed entry dead-lettered...
    expect(await redis.xlen(DLQ)).toBe(1);
    // ...and nothing left pending (both acked).
    const pending = (await redis.xpending(STREAM, GROUP)) as [number, ...unknown[]];
    expect(Number(pending[0])).toBe(0);
  });

  it('logs (and acks) a duplicate reservation without re-inserting', async () => {
    await redis.xadd(STREAM, '*', 'user', 'carol', 'rid', 'r2', 'ts', '123', 'product', 'p1');
    const res = (await redis.xreadgroup(
      'GROUP',
      GROUP,
      'c1',
      'COUNT',
      10,
      'STREAMS',
      STREAM,
      '>',
    )) as [string, [string, string[]][]][];
    const entries = res[0][1];

    const store = { insertOrder: vi.fn().mockResolvedValue('duplicate_reservation') };
    await processEntries(store as never, redis, entries);
    expect(store.insertOrder).toHaveBeenCalledTimes(1);

    const pending = (await redis.xpending(STREAM, GROUP)) as [number, ...unknown[]];
    expect(Number(pending[0])).toBe(0);
  });

  it('reclaims a stalled (delivered-but-unacked) entry and terminates', async () => {
    // Deliver an entry to a "dead" consumer that never acks → it sits in the PEL.
    await redis.xadd(STREAM, '*', 'user', 'dave', 'rid', 'r-stall', 'ts', '123', 'product', 'p1');
    await redis.xreadgroup('GROUP', GROUP, 'dead-consumer', 'COUNT', 10, 'STREAMS', STREAM, '>');
    const before = (await redis.xpending(STREAM, GROUP)) as [number, ...unknown[]];
    expect(Number(before[0])).toBe(1);

    const store = { insertOrder: vi.fn().mockResolvedValue('inserted') };
    // If the XAUTOCLAIM cursor loop used the wrong terminal sentinel this would
    // spin forever; the test timeout guards the regression.
    await reclaimStalled(store as never, redis);

    expect(store.insertOrder).toHaveBeenCalledTimes(1);
    expect(store.insertOrder.mock.calls[0][0]).toMatchObject({ reservationId: 'r-stall' });
    const after = (await redis.xpending(STREAM, GROUP)) as [number, ...unknown[]];
    expect(Number(after[0])).toBe(0);
  });
});
