import { hostname } from 'node:os';
import Redis from 'ioredis';
import { OrderStore, type OrderRecord } from './db.js';

/**
 * Persistence consumer: drains the per-sale Redis Stream into Postgres using a
 * consumer group. Delivery is at-least-once (unacknowledged entries stay in the
 * group's Pending Entries List and are reclaimed via XAUTOCLAIM after a crash);
 * the idempotent insert makes duplicate delivery a no-op, giving exactly-once
 * effects.
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://flashsale:flashsale@localhost:5432/flashsale';
const SALE_ID = process.env.SALE_ID ?? 'ss-2026';
const GROUP = process.env.CONSUMER_GROUP ?? 'order-writers';
const CONSUMER_NAME = process.env.CONSUMER_NAME ?? hostname();
const STREAM = `sale:${SALE_ID}:orders`;
const RECLAIM_IDLE_MS = 30_000;

type StreamEntry = [id: string, fields: string[]];

function parseFields(fields: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) {
    out[fields[i]] = fields[i + 1];
  }
  return out;
}

function toOrder(id: string, fields: string[]): OrderRecord | null {
  const f = parseFields(fields);
  if (!f.user || !f.rid) {
    return null;
  }
  return {
    reservationId: f.rid,
    userId: f.user,
    saleId: SALE_ID,
    productId: f.product ?? '',
    reservedAtMs: Number(f.ts ?? Date.now()),
  };
}

function log(msg: string, extra?: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ ts: new Date().toISOString(), consumer: CONSUMER_NAME, msg, ...extra }));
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
    const order = toOrder(id, fields);
    if (order) {
      const inserted = await store.insertOrder(order);
      if (!inserted) {
        log('duplicate order ignored', { rid: order.reservationId });
      }
    } else {
      log('skipping malformed entry', { id });
    }
    // Ack only after the durable write succeeds, so a crash mid-insert leaves
    // the entry in the PEL for redelivery.
    await redis.xack(STREAM, GROUP, id);
  }
}

/** Reclaim entries left pending by a crashed consumer and reprocess them. */
async function reclaimStalled(store: OrderStore, redis: Redis): Promise<void> {
  // ioredis returns [nextCursor, entries, deleted]
  const res = (await redis.xautoclaim(
    STREAM,
    GROUP,
    CONSUMER_NAME,
    RECLAIM_IDLE_MS,
    '0',
    'COUNT',
    100,
  )) as [string, StreamEntry[], string[]];
  const entries = res?.[1] ?? [];
  if (entries.length > 0) {
    log('reclaimed stalled entries', { count: entries.length });
    await processEntries(store, redis, entries);
  }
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

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Consumer failed:', err);
  process.exit(1);
});
