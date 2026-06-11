import { hostname } from 'node:os';
import { writeFile } from 'node:fs/promises';
import Redis from 'ioredis';
import { saleKeys, STREAM_FIELDS } from '@flashsale/contracts';
import { isMainModule } from '@flashsale/contracts/node';
import { OrderStore, type OrderRecord } from './db.js';

/**
 * Persistence consumer: drains the per-sale Redis Stream into Postgres using a
 * consumer group. Delivery is at-least-once (unacknowledged entries stay in the
 * group's Pending Entries List and are reclaimed via XAUTOCLAIM after a crash);
 * the idempotent insert makes duplicate delivery a no-op, giving exactly-once
 * effects. Entries that can never be processed (malformed, or repeatedly
 * failing) are moved to a dead-letter stream instead of being silently dropped
 * or looping forever.
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://flashsale:flashsale@localhost:5432/flashsale';
const SALE_ID = process.env.SALE_ID ?? 'ss-2026';
const GROUP = process.env.CONSUMER_GROUP ?? 'order-writers';
const CONSUMER_NAME = process.env.CONSUMER_NAME ?? hostname();
const STREAM = saleKeys(SALE_ID).stream;
const DLQ = `${STREAM}:dlq`;
const RECLAIM_IDLE_MS = Number(process.env.RECLAIM_IDLE_MS ?? 30_000);
// After this many failed deliveries an entry is considered poison and dead-lettered.
const MAX_DELIVERIES = Number(process.env.MAX_DELIVERIES ?? 5);
// Touched once per loop; a Docker HEALTHCHECK fails it stale so a *wedged* (but
// not crashed) consumer gets restarted. Crashes are caught by the process exit.
const HEARTBEAT_FILE = process.env.HEARTBEAT_FILE ?? '/tmp/consumer-alive';

type StreamEntry = [id: string, fields: string[]];

function parseFields(fields: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) {
    out[fields[i]] = fields[i + 1];
  }
  return out;
}

function toOrder(fields: string[]): OrderRecord | null {
  const f = parseFields(fields);
  const user = f[STREAM_FIELDS.user];
  const rid = f[STREAM_FIELDS.rid];
  if (!user || !rid) {
    return null;
  }
  return {
    reservationId: rid,
    userId: user,
    saleId: SALE_ID,
    productId: f[STREAM_FIELDS.product] ?? '',
    reservedAtMs: Number(f[STREAM_FIELDS.ts] ?? Date.now()),
  };
}

function log(msg: string, extra?: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({ ts: new Date().toISOString(), consumer: CONSUMER_NAME, msg, ...extra }),
  );
}

/** Move an unprocessable entry to the DLQ and ack it so it stops being redelivered. */
async function deadLetter(
  redis: Redis,
  id: string,
  fields: string[],
  reason: string,
): Promise<void> {
  await redis.xadd(DLQ, '*', 'reason', reason, 'origId', id, ...fields);
  await redis.xack(STREAM, GROUP, id);
  log('dead-lettered entry', { id, reason });
}

async function ensureGroup(redis: Redis): Promise<void> {
  try {
    // '0' so any entries that predate the group still get delivered. MKSTREAM
    // creates the stream if the sale hasn't produced an order yet.
    await redis.xgroup('CREATE', STREAM, GROUP, '0', 'MKSTREAM');
    log('created consumer group', { group: GROUP, stream: STREAM });
  } catch (err) {
    if (err instanceof Error && err.message.includes('BUSYGROUP')) {
      log('consumer group already exists', { group: GROUP });
    } else {
      throw err;
    }
  }
}

async function processEntries(
  store: OrderStore,
  redis: Redis,
  entries: StreamEntry[],
): Promise<void> {
  for (const [id, fields] of entries) {
    const order = toOrder(fields);
    if (!order) {
      // Malformed and will never become valid — dead-letter rather than drop.
      await deadLetter(redis, id, fields, 'malformed');
      continue;
    }
    const result = await store.insertOrder(order);
    if (result === 'duplicate_reservation') {
      log('duplicate order ignored', { rid: order.reservationId });
    } else if (result === 'duplicate_user') {
      // The Lua dedup should make this impossible — surface it loudly.
      log('ANOMALY: second reservation for an already-winning user', {
        rid: order.reservationId,
        userId: order.userId,
      });
    }
    // Ack only after the durable write succeeds, so a crash mid-insert leaves
    // the entry in the PEL for redelivery. A thrown insert (real DB error)
    // propagates and is NOT acked — the loop's reclaim will retry it.
    await redis.xack(STREAM, GROUP, id);
  }
}

/**
 * Dead-letter entries that have failed too many times so they stop blocking the
 * group. XPENDING (extended) exposes the per-entry delivery count.
 */
async function dlqPoisonEntries(redis: Redis): Promise<void> {
  const pending = (await redis.xpending(STREAM, GROUP, 'IDLE', RECLAIM_IDLE_MS, '-', '+', 100)) as [
    id: string,
    consumer: string,
    idleMs: number,
    deliveries: number,
  ][];

  for (const [id, , , deliveries] of pending ?? []) {
    if (deliveries >= MAX_DELIVERIES) {
      const range = (await redis.xrange(STREAM, id, id)) as StreamEntry[];
      const fields = range[0]?.[1] ?? [];
      await deadLetter(redis, id, fields, `max-deliveries(${deliveries})`);
    }
  }
}

/** Reclaim entries left pending by a crashed consumer and reprocess them. */
async function reclaimStalled(store: OrderStore, redis: Redis): Promise<void> {
  await dlqPoisonEntries(redis);

  // Drain the whole PEL: XAUTOCLAIM returns a cursor; keep going until it wraps
  // back to the start sentinel '0-0', otherwise entries past the first COUNT
  // would starve. (The terminal cursor is the stream id '0-0', NOT '0'.)
  const START = '0-0';
  let cursor = START;
  do {
    const res = (await redis.xautoclaim(
      STREAM,
      GROUP,
      CONSUMER_NAME,
      RECLAIM_IDLE_MS,
      cursor,
      'COUNT',
      100,
    )) as [string, StreamEntry[], string[]];
    cursor = res?.[0] ?? START;
    const entries = res?.[1] ?? [];
    // Third element = PEL ids that no longer exist in the stream (trimmed/XDEL'd
    // out from under us). With inline trimming removed this should always be
    // empty; if it isn't, an order was lost before persistence — surface it loudly
    // so reconciliation/alerting can act rather than letting it vanish silently.
    const deleted = res?.[2] ?? [];
    if (deleted.length > 0) {
      log('DATA LOSS: pending entries trimmed before persistence', { ids: deleted });
    }
    if (entries.length > 0) {
      log('reclaimed stalled entries', { count: entries.length });
      await processEntries(store, redis, entries);
    }
  } while (cursor !== START);
}

async function main(): Promise<void> {
  const store = new OrderStore(DATABASE_URL);
  // Retry schema init until Postgres is reachable (compose ordering).
  for (let attempt = 1; ; attempt++) {
    try {
      await store.init();
      break;
    } catch (err) {
      if (attempt >= 30) throw err;
      log('waiting for postgres', { attempt });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  const redis = new Redis(REDIS_URL);
  await ensureGroup(redis);
  log('consumer started', { stream: STREAM, group: GROUP });

  let running = true;
  const shutdown = async (signal: string): Promise<void> => {
    log('shutting down', { signal });
    running = false;
    await redis.quit();
    await store.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  let sinceReclaim = 0;
  while (running) {
    try {
      const res = (await redis.xreadgroup(
        'GROUP',
        GROUP,
        CONSUMER_NAME,
        'COUNT',
        100,
        'BLOCK',
        5000,
        'STREAMS',
        STREAM,
        '>',
      )) as [string, StreamEntry[]][] | null;

      if (res) {
        for (const [, entries] of res) {
          await processEntries(store, redis, entries);
        }
      }

      // Periodically sweep for entries abandoned by crashed consumers.
      if (++sinceReclaim >= 5 || !res) {
        sinceReclaim = 0;
        await reclaimStalled(store, redis);
      }

      // Liveness heartbeat — a stalled loop stops refreshing it.
      await writeFile(HEARTBEAT_FILE, new Date().toISOString()).catch(() => {});
    } catch (err) {
      if (!running) break;
      const msg = String(err);
      // The stream (and with it the consumer group) can be deleted by an admin
      // reset or a seed. Self-heal by recreating the group rather than spinning
      // on NOGROUP forever.
      if (msg.includes('NOGROUP')) {
        log('consumer group missing — recreating', {});
        try {
          await ensureGroup(redis);
        } catch (e) {
          log('group recreate failed', { error: String(e) });
        }
        continue;
      }
      log('loop error', { error: msg });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

// Exported for unit tests.
export { parseFields, toOrder, processEntries, reclaimStalled, ensureGroup, STREAM, DLQ, GROUP };

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('Consumer failed:', err);
    process.exit(1);
  });
}
