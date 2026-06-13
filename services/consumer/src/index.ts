import { writeFile } from 'node:fs/promises';
import closeWithGrace from 'close-with-grace';
import Redis from 'ioredis';
import { saleKeys, STREAM_FIELDS } from '@flashsale/shared';
import { isMainModule } from '@flashsale/shared/node';
import { loadConsumerEnv, type ConsumerEnv } from './env.js';
import { createLogger, type ConsumerLogger } from './logger.js';
import { initStoreWithRetry, OrderStore, type OrderRecord } from './db.js';
import { redisErrorCode } from './redis-errors.js';
import { logReconcileReport, reconcile } from './reconcile.js';
import {
  parseXAutoClaimReply,
  parseXClaimReply,
  parseXPendingExtended,
  parseXReadGroupReply,
  type StreamEntry,
} from './stream-replies.js';

/**
 * Persistence consumer: drains the per-sale Redis Stream into Postgres via a
 * consumer group (at-least-once; the idempotent insert gives exactly-once
 * effects). Unprocessable entries go to a dead-letter stream; transient DB
 * failures stay pending so a Postgres outage pauses consumption instead of
 * discarding orders.
 */

/** Everything the processing functions need, built once at startup. */
export interface ConsumerContext {
  env: ConsumerEnv;
  redis: Redis;
  store: Pick<OrderStore, 'insertOrder'>;
  log: ConsumerLogger;
  stream: string;
  dlq: string;
}

export function buildContext(
  env: ConsumerEnv,
  redis: Redis,
  store: Pick<OrderStore, 'insertOrder'>,
  log: ConsumerLogger,
): ConsumerContext {
  const stream = saleKeys(env.saleId).stream;
  return { env, redis, store, log, stream, dlq: `${stream}:dlq` };
}

export function parseFields(fields: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) {
    out[fields[i]] = fields[i + 1];
  }
  return out;
}

export function toOrder(fields: string[], saleId: string): OrderRecord | null {
  const f = parseFields(fields);
  const user = f[STREAM_FIELDS.user];
  const rid = f[STREAM_FIELDS.rid];
  if (!user || !rid) {
    return null;
  }
  return {
    reservationId: rid,
    userId: user,
    saleId,
    productId: f[STREAM_FIELDS.product] ?? '',
    reservedAtMs: Number(f[STREAM_FIELDS.ts] ?? Date.now()),
  };
}

/**
 * Permanent = retrying this exact row can never succeed: SQLSTATE classes 22
 * (data), 23 (integrity), 42 (syntax/access). Socket errors and connection
 * classes (08, 53, 57) are transient and must stay pending, not dead-letter.
 */
export function isPermanentDbError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  if (typeof code !== 'string' || code.length !== 5) return false;
  return code.startsWith('22') || code.startsWith('23') || code.startsWith('42');
}

/** Move an unprocessable entry to the DLQ and ack it so it stops being redelivered. */
async function deadLetter(
  ctx: ConsumerContext,
  id: string,
  fields: string[],
  reason: string,
): Promise<void> {
  await ctx.redis.xadd(ctx.dlq, '*', 'reason', reason, 'origId', id, ...fields);
  await ctx.redis.xack(ctx.stream, ctx.env.group, id);
  ctx.log.warn({ id, reason }, 'dead-lettered entry');
}

export async function ensureGroup(ctx: ConsumerContext): Promise<void> {
  try {
    // '0' so any entries that predate the group still get delivered. MKSTREAM
    // creates the stream if the sale hasn't produced an order yet.
    await ctx.redis.xgroup('CREATE', ctx.stream, ctx.env.group, '0', 'MKSTREAM');
    ctx.log.info({ group: ctx.env.group, stream: ctx.stream }, 'created consumer group');
  } catch (err) {
    if (redisErrorCode(err) === 'BUSYGROUP') {
      ctx.log.info({ group: ctx.env.group }, 'consumer group already exists');
    } else {
      throw err;
    }
  }
}

export async function processEntries(ctx: ConsumerContext, entries: StreamEntry[]): Promise<void> {
  for (const [id, fields] of entries) {
    const order = toOrder(fields, ctx.env.saleId);
    if (!order) {
      // Malformed and will never become valid — dead-letter rather than drop.
      await deadLetter(ctx, id, fields, 'malformed');
      continue;
    }
    let result;
    try {
      result = await ctx.store.insertOrder(order);
    } catch (err) {
      if (isPermanentDbError(err)) {
        // This row can never insert (e.g. NOT NULL violation) — retrying just
        // burns delivery counts. Park it where replay/inspection can find it.
        await deadLetter(ctx, id, fields, `permanent-db-error(${(err as { code?: string }).code})`);
        continue;
      }
      // Transient (connection/timeout): rethrow WITHOUT acking. The entry stays
      // in the PEL and the main loop backs off, so a DB outage pauses
      // consumption instead of dead-lettering valid orders.
      throw err;
    }
    if (result === 'duplicate_reservation') {
      ctx.log.info({ rid: order.reservationId }, 'duplicate order ignored');
    } else if (result === 'duplicate_user') {
      // The Lua dedup should make this impossible — page on it.
      ctx.log.error(
        { rid: order.reservationId, userId: order.userId },
        'ANOMALY: second reservation for an already-winning user',
      );
    }
    // Ack only after the durable write succeeds, so a crash mid-insert leaves
    // the entry in the PEL for redelivery.
    await ctx.redis.xack(ctx.stream, ctx.env.group, id);
  }
}

/**
 * Dead-letter entries that have failed too many times so they stop blocking the
 * group. XPENDING (extended) exposes the per-entry delivery count.
 */
export async function dlqPoisonEntries(ctx: ConsumerContext): Promise<void> {
  const pending = parseXPendingExtended(
    await ctx.redis.xpending(
      ctx.stream,
      ctx.env.group,
      'IDLE',
      ctx.env.reclaimIdleMs,
      '-',
      '+',
      100,
    ),
  );

  for (const { id, deliveries } of pending) {
    if (deliveries >= ctx.env.maxDeliveries) {
      // Claim before dead-lettering: XCLAIM atomically transfers ownership, so
      // if another replica persisted+acked this entry after our XPENDING
      // snapshot, the claim returns nothing and we skip — no stale DLQ copy.
      const claimed = parseXClaimReply(
        await ctx.redis.xclaim(ctx.stream, ctx.env.group, ctx.env.consumerName, 0, id),
      );
      const entry = claimed[0];
      if (!entry) continue;
      await deadLetter(ctx, id, entry[1], `max-deliveries(${deliveries})`);
    }
  }
}

/** Reclaim entries left pending by a crashed consumer and reprocess them. */
export async function reclaimStalled(ctx: ConsumerContext): Promise<void> {
  await dlqPoisonEntries(ctx);

  // Drain the whole PEL: XAUTOCLAIM returns a cursor; keep going until it wraps
  // back to the start sentinel '0-0', otherwise entries past the first COUNT
  // would starve. (The terminal cursor is the stream id '0-0', NOT '0'.)
  const START = '0-0';
  let cursor = START;
  do {
    const {
      cursor: next,
      entries,
      deleted,
    } = parseXAutoClaimReply(
      await ctx.redis.xautoclaim(
        ctx.stream,
        ctx.env.group,
        ctx.env.consumerName,
        ctx.env.reclaimIdleMs,
        cursor,
        'COUNT',
        100,
      ),
    );
    cursor = next;
    // `deleted` = PEL ids that no longer exist in the stream (trimmed/XDEL'd
    // out from under us). With inline trimming removed this should always be
    // empty; if it isn't, an order was lost before persistence — error-level so
    // alerting can act rather than letting it vanish silently.
    if (deleted.length > 0) {
      ctx.log.error({ ids: deleted }, 'DATA LOSS: pending entries trimmed before persistence');
    }
    if (entries.length > 0) {
      ctx.log.warn({ count: entries.length }, 'reclaimed stalled entries');
      await processEntries(ctx, entries);
    }
  } while (cursor !== START);
}

/**
 * The consume/reclaim/reconcile loop. Runs until `shouldStop()` flips true, then
 * returns once the in-flight batch has finished — connection teardown happens in
 * `main()` after this resolves, so we never close redis/pg mid-batch.
 */
async function runLoop(
  ctx: ConsumerContext,
  store: OrderStore,
  redis: Redis,
  shouldStop: () => boolean,
): Promise<void> {
  const { env, log } = ctx;
  let sinceReclaim = 0;
  let backoffMs = 1_000;
  // Continuous reconciliation is best-effort: a failed check logs and the
  // loop keeps consuming.
  let lastReconcileMs = 0;
  let prevPending = 0;
  while (!shouldStop()) {
    try {
      const res = parseXReadGroupReply(
        await redis.xreadgroup(
          'GROUP',
          env.group,
          env.consumerName,
          'COUNT',
          100,
          'BLOCK',
          5000,
          'STREAMS',
          ctx.stream,
          '>',
        ),
      );

      if (res) {
        for (const [, entries] of res) {
          await processEntries(ctx, entries);
        }
      }

      // Periodically sweep for entries abandoned by crashed consumers.
      if (++sinceReclaim >= 5 || !res) {
        sinceReclaim = 0;
        await reclaimStalled(ctx);
      }

      if (env.reconcileIntervalMs > 0 && Date.now() - lastReconcileMs >= env.reconcileIntervalMs) {
        lastReconcileMs = Date.now();
        try {
          prevPending = logReconcileReport(
            log,
            await reconcile(redis, store, env.saleId),
            prevPending,
          );
        } catch (err) {
          log.warn({ error: String(err) }, 'reconcile check failed');
        }
      }

      backoffMs = 1_000; // healthy pass — reset the backoff
      // Liveness heartbeat — a stalled loop stops refreshing it.
      await writeFile(env.heartbeatFile, new Date().toISOString()).catch(() => {});
    } catch (err) {
      if (shouldStop()) break;
      const msg = String(err);
      // The stream (and with it the consumer group) can be deleted by an admin
      // reset or a forced seed. Self-heal by recreating the group rather than
      // spinning on NOGROUP forever.
      if (redisErrorCode(err) === 'NOGROUP') {
        log.warn({}, 'consumer group missing — recreating');
        try {
          await ensureGroup(ctx);
        } catch (e) {
          log.warn({ error: String(e) }, 'group recreate failed');
        }
        continue;
      }
      // Exponential backoff (capped): a down Postgres pauses consumption
      // instead of hammering it while delivery counters climb.
      log.warn({ error: msg, backoffMs }, 'loop error — backing off');
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  }
}

async function main(): Promise<void> {
  const env = loadConsumerEnv();
  const log = createLogger('consumer', env.logLevel);
  const store = new OrderStore(env.databaseUrl);
  await initStoreWithRetry(store, log);

  const redis = new Redis(env.redisUrl);
  const ctx = buildContext(env, redis, store, log);
  await ensureGroup(ctx);
  log.info(
    { stream: ctx.stream, group: env.group, consumer: env.consumerName },
    'consumer started',
  );

  // Graceful shutdown via close-with-grace: flip the flag so the loop drains its
  // current batch and exits, await that, then close redis/pg. `delay` is the same
  // 8s hard ceiling the hand-rolled handler used — if the loop is wedged
  // mid-network-call, close-with-grace force-exits after it elapses.
  let running = true;
  const loopDone = runLoop(ctx, store, redis, () => !running);

  closeWithGrace(
    { delay: 8_000, logger: { error: (...a) => log.error({ args: a }, 'shutdown error') } },
    async ({ signal }) => {
      log.info({ signal }, 'shutting down — draining current batch');
      running = false;
      // Wait for the in-flight batch to finish and the loop to exit.
      await loopDone;
      // Loop drained — now it is safe to close the connections.
      await redis.quit().catch(() => redis.disconnect());
      await store.close();
      log.info({}, 'consumer stopped');
    },
  );

  // Keep main() alive until the loop ends. On signal the loop exits (running
  // flipped) and the close-with-grace handler tears down connections; on an
  // unexpected loop return we fall through and close-with-grace's manual close
  // is not needed because the process has nothing left to do.
  await loopDone;
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('Consumer failed:', err);
    process.exit(1);
  });
}
