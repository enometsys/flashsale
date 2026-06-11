import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';
import { saleKeys, STREAM_FIELDS } from '@flashsale/contracts';
import {
  buildContext,
  ensureGroup,
  parseFields,
  processEntries,
  reclaimStalled,
  toOrder,
  isPermanentDbError,
  type ConsumerContext,
} from '../src/index.js';
import { redisReachable, REDIS_URL, spyLogger, testEnv } from './helpers.js';

const HAS_REDIS = await redisReachable();

describe('parseFields / toOrder', () => {
  it('parses flat field arrays into objects', () => {
    expect(parseFields(['user', 'alice', 'rid', 'r1'])).toEqual({ user: 'alice', rid: 'r1' });
  });

  it('maps a well-formed entry to an order', () => {
    const order = toOrder(
      ['user', 'alice', 'rid', 'r1', 'ts', '1700000000000', 'product', 'p1'],
      'sale-x',
    );
    expect(order).toMatchObject({
      userId: 'alice',
      reservationId: 'r1',
      productId: 'p1',
      saleId: 'sale-x',
      reservedAtMs: 1_700_000_000_000,
    });
  });

  it('returns null for a malformed entry (missing rid)', () => {
    expect(toOrder(['user', 'alice'], 'sale-x')).toBeNull();
  });
});

describe('isPermanentDbError', () => {
  it('condemns data/integrity/SQL SQLSTATE classes', () => {
    expect(isPermanentDbError({ code: '23502' })).toBe(true); // not_null_violation
    expect(isPermanentDbError({ code: '22P02' })).toBe(true); // invalid_text_representation
    expect(isPermanentDbError({ code: '42601' })).toBe(true); // syntax_error
  });

  it('treats connection/resource trouble as transient', () => {
    expect(isPermanentDbError({ code: 'ECONNREFUSED' })).toBe(false); // socket-level
    expect(isPermanentDbError({ code: '08006' })).toBe(false); // connection_failure
    expect(isPermanentDbError({ code: '57P01' })).toBe(false); // admin_shutdown
    expect(isPermanentDbError(new Error('boom'))).toBe(false); // no code at all
  });
});

/** Fresh isolated rig: own sale id, own context, own group. */
function makeRig(redis: Redis, over: { maxDeliveries?: number } = {}) {
  const saleId = `ctest-${randomUUID()}`;
  const log = spyLogger();
  const insertOrder = vi.fn().mockResolvedValue('inserted');
  const env = testEnv(saleId, over.maxDeliveries ? { maxDeliveries: over.maxDeliveries } : {});
  const ctx = buildContext(env, redis, { insertOrder }, log);
  return { saleId, ctx, log, insertOrder };
}

async function readBatch(ctx: ConsumerContext, consumer = 'c1') {
  const res = (await ctx.redis.xreadgroup(
    'GROUP',
    ctx.env.group,
    consumer,
    'COUNT',
    10,
    'STREAMS',
    ctx.stream,
    '>',
  )) as [string, [string, string[]][]][] | null;
  return res?.[0]?.[1] ?? [];
}

async function pendingCount(ctx: ConsumerContext): Promise<number> {
  const pending = (await ctx.redis.xpending(ctx.stream, ctx.env.group)) as [number, ...unknown[]];
  return Number(pending[0]);
}

describe.skipIf(!HAS_REDIS)('processEntries (real Redis stream)', () => {
  let redis: Redis;

  beforeAll(async () => {
    redis = new Redis(REDIS_URL);
  });

  afterAll(async () => {
    await redis.quit();
  });

  async function cleanup(ctx: ConsumerContext) {
    await redis.del(ctx.stream, ctx.dlq);
  }

  it('persists a valid entry, dead-letters a malformed one, and acks both', async () => {
    const { ctx, insertOrder } = makeRig(redis);
    await ensureGroup(ctx);
    await redis.xadd(ctx.stream, '*', 'user', 'alice', 'rid', 'r1', 'ts', '123', 'product', 'p1');
    await redis.xadd(ctx.stream, '*', 'user', 'bob'); // malformed: no rid

    const entries = await readBatch(ctx);
    expect(entries.length).toBe(2);
    await processEntries(ctx, entries);

    // Valid entry persisted...
    expect(insertOrder).toHaveBeenCalledTimes(1);
    expect(insertOrder.mock.calls[0][0]).toMatchObject({ userId: 'alice', reservationId: 'r1' });
    // ...malformed entry dead-lettered...
    expect(await redis.xlen(ctx.dlq)).toBe(1);
    // ...and nothing left pending (both acked).
    expect(await pendingCount(ctx)).toBe(0);
    await cleanup(ctx);
  });

  it('logs (and acks) a duplicate reservation without re-inserting', async () => {
    const { ctx, insertOrder, log } = makeRig(redis);
    insertOrder.mockResolvedValue('duplicate_reservation');
    await ensureGroup(ctx);
    await redis.xadd(ctx.stream, '*', 'user', 'carol', 'rid', 'r2', 'ts', '123', 'product', 'p1');

    await processEntries(ctx, await readBatch(ctx));
    expect(insertOrder).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith({ rid: 'r2' }, 'duplicate order ignored');
    expect(await pendingCount(ctx)).toBe(0);
    await cleanup(ctx);
  });

  it('logs the duplicate-user ANOMALY at error level', async () => {
    const { ctx, insertOrder, log } = makeRig(redis);
    insertOrder.mockResolvedValue('duplicate_user');
    await ensureGroup(ctx);
    await redis.xadd(ctx.stream, '*', 'user', 'eve', 'rid', 'r3', 'ts', '123', 'product', 'p1');

    await processEntries(ctx, await readBatch(ctx));
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'eve' }),
      expect.stringContaining('ANOMALY'),
    );
    await cleanup(ctx);
  });

  it('a transient DB failure leaves the entry pending — not acked, not dead-lettered', async () => {
    const { ctx, insertOrder } = makeRig(redis);
    insertOrder.mockRejectedValue(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    await ensureGroup(ctx);
    await redis.xadd(ctx.stream, '*', 'user', 'dana', 'rid', 'r4', 'ts', '123', 'product', 'p1');

    await expect(processEntries(ctx, await readBatch(ctx))).rejects.toThrow('refused');
    expect(await pendingCount(ctx)).toBe(1); // still pending → will be retried
    expect(await redis.xlen(ctx.dlq)).toBe(0); // NOT dead-lettered
    await cleanup(ctx);
  });

  it('a permanent DB rejection dead-letters the entry and acks it', async () => {
    const { ctx, insertOrder, log } = makeRig(redis);
    insertOrder.mockRejectedValue(Object.assign(new Error('null'), { code: '23502' }));
    await ensureGroup(ctx);
    await redis.xadd(ctx.stream, '*', 'user', 'finn', 'rid', 'r5', 'ts', '123', 'product', 'p1');

    await processEntries(ctx, await readBatch(ctx)); // resolves — no rethrow
    expect(await redis.xlen(ctx.dlq)).toBe(1);
    expect(await pendingCount(ctx)).toBe(0);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'permanent-db-error(23502)' }),
      'dead-lettered entry',
    );
    await cleanup(ctx);
  });
});

describe.skipIf(!HAS_REDIS)('reclaim & poison handling (real Redis stream)', () => {
  let redis: Redis;

  beforeAll(async () => {
    redis = new Redis(REDIS_URL);
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('reclaims a stalled (delivered-but-unacked) entry and terminates', async () => {
    const { ctx, insertOrder } = makeRig(redis);
    await ensureGroup(ctx);
    // Deliver an entry to a "dead" consumer that never acks → it sits in the PEL.
    await redis.xadd(ctx.stream, '*', 'user', 'dave', 'rid', 'r-stall', 'ts', '1', 'product', 'p');
    await readBatch(ctx, 'dead-consumer');
    expect(await pendingCount(ctx)).toBe(1);

    // If the XAUTOCLAIM cursor loop used the wrong terminal sentinel this would
    // spin forever; the test timeout guards the regression.
    await reclaimStalled(ctx);

    expect(insertOrder).toHaveBeenCalledTimes(1);
    expect(insertOrder.mock.calls[0][0]).toMatchObject({ reservationId: 'r-stall' });
    expect(await pendingCount(ctx)).toBe(0);
    await redis.del(ctx.stream, ctx.dlq);
  });

  it('dead-letters an entry once its delivery count reaches the cap', async () => {
    const { ctx, insertOrder, log } = makeRig(redis, { maxDeliveries: 2 });
    await ensureGroup(ctx);
    await redis.xadd(ctx.stream, '*', 'user', 'gabe', 'rid', 'r-poison', 'ts', '1', 'product', 'p');

    // Drive the delivery count to the cap without acking: deliver, then claim
    // (XCLAIM increments the delivery counter on each transfer).
    await readBatch(ctx, 'dead-consumer');
    await redis.xclaim(ctx.stream, ctx.env.group, 'another-consumer', 0, await lastId(ctx));

    await reclaimStalled(ctx);

    expect(await redis.xlen(ctx.dlq)).toBe(1);
    const [[, dlqFields]] = (await redis.xrange(ctx.dlq, '-', '+')) as [string, string[]][];
    const f = parseFields(dlqFields);
    expect(f.reason).toMatch(/^max-deliveries\(/);
    expect(f.rid).toBe('r-poison');
    expect(await pendingCount(ctx)).toBe(0); // acked out of the PEL
    expect(insertOrder).not.toHaveBeenCalled(); // poison was never re-inserted
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: expect.stringContaining('max-deliveries') }),
      'dead-lettered entry',
    );
    await redis.del(ctx.stream, ctx.dlq);
  });

  it('surfaces XDEL-under-PEL as a DATA LOSS error', async () => {
    const { ctx, log } = makeRig(redis);
    await ensureGroup(ctx);
    await redis.xadd(ctx.stream, '*', 'user', 'hana', 'rid', 'r-gone', 'ts', '1', 'product', 'p');
    const id = await lastId(ctx);
    await readBatch(ctx, 'dead-consumer'); // pending...
    await redis.xdel(ctx.stream, id); // ...then deleted out from under the PEL

    await reclaimStalled(ctx);

    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ ids: [id] }),
      expect.stringContaining('DATA LOSS'),
    );
    await redis.del(ctx.stream, ctx.dlq);
  });

  async function lastId(ctx: ConsumerContext): Promise<string> {
    const entries = (await redis.xrange(ctx.stream, '-', '+')) as [string, string[]][];
    return entries[entries.length - 1][0];
  }
});

describe.skipIf(!HAS_REDIS)('producer → consumer stream field contract', () => {
  let redis: Redis;

  beforeAll(async () => {
    redis = new Redis(REDIS_URL);
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('purchase.lua emits exactly the fields toOrder parses (pinned to STREAM_FIELDS)', async () => {
    // EVAL the real producer script against a seeded sale, then assert the
    // consumer can parse its output. This is the one test that fails if either
    // side renames a stream field without the other (the Lua cannot import
    // STREAM_FIELDS, so this rig is what pins the producer half).
    const lua = readFileSync(new URL('../../server/src/lua/purchase.lua', import.meta.url), 'utf8');
    const saleId = `ctest-${randomUUID()}`;
    const k = saleKeys(saleId);
    const now = Date.now();
    await redis.hset(k.meta, {
      saleId,
      productId: 'p1',
      totalStock: 5,
      startMs: now - 1000,
      endMs: now + 60_000,
    });
    await redis.set(k.stock, 5);

    const code = await redis.eval(lua, 4, k.stock, k.buyers, k.stream, k.meta, 'alice', 'rid-1');
    expect(code).toBe(0); // SUCCESS

    const [[, fields]] = (await redis.xrange(k.stream, '-', '+')) as [string, string[]][];
    const parsed = parseFields(fields);
    // Field names match the shared contract exactly — no extras, no renames.
    expect(Object.keys(parsed).sort()).toEqual(Object.values(STREAM_FIELDS).sort());

    const order = toOrder(fields, saleId);
    expect(order).toMatchObject({
      userId: 'alice',
      reservationId: 'rid-1',
      productId: 'p1',
      saleId,
    });
    expect(order?.reservedAtMs).toBeGreaterThan(now - 5_000);

    await redis.del(k.meta, k.stock, k.buyers, k.stream);
  });
});
