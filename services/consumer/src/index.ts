import { writeFile } from 'node:fs/promises';
import Redis from 'ioredis';
import { saleKeys, STREAM_FIELDS } from '@flashsale/contracts';
import { isMainModule } from '@flashsale/contracts/node';
import { loadConsumerEnv, type ConsumerEnv } from './env.js';
import { createLogger, type ConsumerLogger } from './logger.js';
import { OrderStore, type OrderRecord } from './db.js';

/**
 * Persistence consumer: drains the per-sale Redis Stream into Postgres using a
 * consumer group. Delivery is at-least-once (unacknowledged entries stay in the
 * group's Pending Entries List and are reclaimed via XAUTOCLAIM after a crash);
 * the idempotent insert makes duplicate delivery a no-op, giving exactly-once
 * effects. Entries that can never be processed (malformed, permanent DB
 * rejection, or repeatedly failing) are moved to a dead-letter stream — and can
 * be re-driven later with `npm run replay-dlq` — instead of being silently
 * dropped or looping forever. Transient DB failures (connection refused,
 * timeouts) are NOT dead-lettered: the entry stays pending and the loop backs
 * off, so a Postgres outage pauses consumption rather than discarding orders.
 */

type StreamEntry = [id: string, fields: string[]];

/**
 * Everything the processing functions need, built once at startup (or by a
 * test): config, connections, logger, and the derived stream/DLQ keys.
 */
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
 * Permanent = retrying this exact row can never succeed. SQLSTATE classes 22
 * (data exception), 23 (integrity violation) and 42 (syntax/access) condemn
 * the data or the SQL, not the connection. Socket-level errors (ECONNREFUSED,
 * ETIMEDOUT — no 5-char SQLSTATE) and connection/resource classes (08, 53, 57)
 * are transient: the entry must stay pending, not be dead-lettered.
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
    if (err instanceof Error && err.message.includes('BUSYGROUP')) {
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
  const pending = (await ctx.redis.xpending(
    ctx.stream,
    ctx.env.group,
    'IDLE',
    ctx.env.reclaimIdleMs,
    '-',
    '+',
    100,
  )) as [id: string, consumer: string, idleMs: number, deliveries: number][];

  for (const [id, , , deliveries] of pending ?? []) {
    if (deliveries >= ctx.env.maxDeliveries) {
      // Claim before dead-lettering: XCLAIM atomically transfers ownership, so
      // if another replica persisted+acked this entry after our XPENDING
      // snapshot, the claim returns nothing and we skip — no stale DLQ copy.
      const claimed = (await ctx.redis.xclaim(
        ctx.stream,
        ctx.env.group,
        ctx.env.consumerName,
        0,
        id,
      )) as StreamEntry[];
      const entry = claimed?.[0];
      if (!entry) continue;
      await deadLetter(ctx, id, entry[1] ?? [], `max-deliveries(${deliveries})`);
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
    const res = (await ctx.redis.xautoclaim(
      ctx.stream,
      ctx.env.group,
      ctx.env.consumerName,
      ctx.env.reclaimIdleMs,
      cursor,
      'COUNT',
      100,
    )) as [string, StreamEntry[], string[]];
    cursor = res?.[0] ?? START;
    const entries = res?.[1] ?? [];
    // Third element = PEL ids that no longer exist in the stream (trimmed/XDEL'd
    // out from under us). With inline trimming removed this should always be
    // empty; if it isn't, an order was lost before persistence — error-level so
    // alerting can act rather than letting it vanish silently.
    const deleted = res?.[2] ?? [];
    if (deleted.length > 0) {
      ctx.log.error({ ids: deleted }, 'DATA LOSS: pending entries trimmed before persistence');
    }
    if (entries.length > 0) {
      ctx.log.warn({ count: entries.length }, 'reclaimed stalled entries');
      await processEntries(ctx, entries);
    }
  } while (cursor !== START);
}

async function main(): Promise<void> {
  const env = loadConsumerEnv();
  const log = createLogger('consumer', env.logLevel);
  const store = new OrderStore(env.databaseUrl);
  // Retry schema init until Postgres is reachable (compose ordering).
  for (let attempt = 1; ; attempt++) {
    try {
      await store.init();
      break;
    } catch (err) {
      if (attempt >= 30) throw err;
      log.info({ attempt }, 'waiting for postgres');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  const redis = new Redis(env.redisUrl);
  const ctx = buildContext(env, redis, store, log);
  await ensureGroup(ctx);
  log.info(
    { stream: ctx.stream, group: env.group, consumer: env.consumerName },
    'consumer started',
  );

  // Graceful shutdown: flip the flag and let the loop drain its current batch
  // (the blocking read returns within its 5s window), then close connections at
  // the end of main() — never out from under in-flight commands. The unref'd
  // timer is a hard ceiling in case the loop is wedged mid-network-call.
  let running = true;
  const stop = (signal: string): void => {
    log.info({ signal }, 'shutting down — draining current batch');
    running = false;
    const force = setTimeout(() => process.exit(1), 8_000);
    force.unref();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));

  let sinceReclaim = 0;
  let backoffMs = 1_000;
  while (running) {
    try {
      const res = (await redis.xreadgroup(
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
      )) as [string, StreamEntry[]][] | null;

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

      backoffMs = 1_000; // healthy pass — reset the backoff
      // Liveness heartbeat — a stalled loop stops refreshing it.
      await writeFile(env.heartbeatFile, new Date().toISOString()).catch(() => {});
    } catch (err) {
      if (!running) break;
      const msg = String(err);
      // The stream (and with it the consumer group) can be deleted by an admin
      // reset or a forced seed. Self-heal by recreating the group rather than
      // spinning on NOGROUP forever.
      if (msg.includes('NOGROUP')) {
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

  // Loop drained — now it is safe to close the connections.
  await redis.quit().catch(() => redis.disconnect());
  await store.close();
  log.info({}, 'consumer stopped');
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('Consumer failed:', err);
    process.exit(1);
  });
}
