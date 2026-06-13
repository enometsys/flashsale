import Redis from 'ioredis';
import { isMainModule } from '@flashsale/shared/node';
import { loadConsumerEnv } from './env.js';
import { createLogger } from './logger.js';
import { OrderStore } from './db.js';
import { buildContext, toOrder, type ConsumerContext } from './index.js';
import { parseXRangeReply } from './stream-replies.js';

/**
 * Re-drive dead-lettered orders into Postgres: the recovery path for entries
 * that were poisoned by a transient condition (e.g. a long DB outage walking
 * valid orders over the delivery cap before backoff kicked in).
 *
 * Safe to run any time: inserts are idempotent (`ON CONFLICT (reservation_id)
 * DO NOTHING`), so replaying an already-persisted order is a no-op. Entries
 * that are still malformed are left in the DLQ for human inspection.
 */

/** DLQ entries are `['reason', r, 'origId', o, ...original stream fields]`. */
function stripDlqMeta(fields: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (fields[i] === 'reason' || fields[i] === 'origId') continue;
    out.push(fields[i], fields[i + 1]);
  }
  return out;
}

export async function replayDlq(
  ctx: ConsumerContext,
): Promise<{ replayed: number; skipped: number }> {
  let replayed = 0;
  let skipped = 0;
  const entries = parseXRangeReply(await ctx.redis.xrange(ctx.dlq, '-', '+'));
  for (const [id, fields] of entries) {
    const order = toOrder(stripDlqMeta(fields), ctx.env.saleId);
    if (!order) {
      skipped++;
      ctx.log.warn({ id }, 'replay: entry still malformed — leaving in DLQ');
      continue;
    }
    const result = await ctx.store.insertOrder(order); // idempotent
    await ctx.redis.xdel(ctx.dlq, id);
    replayed++;
    ctx.log.info({ id, rid: order.reservationId, result }, 'replayed DLQ entry');
  }
  return { replayed, skipped };
}

// CLI entrypoint: `npm run -w @flashsale/consumer replay-dlq`
if (isMainModule(import.meta.url)) {
  const env = loadConsumerEnv();
  const log = createLogger('replay-dlq', env.logLevel);
  const redis = new Redis(env.redisUrl);
  const store = new OrderStore(env.databaseUrl);

  store
    .init()
    .then(() => replayDlq(buildContext(env, redis, store, log)))
    .then(async (summary) => {
      log.info(summary, 'replay complete');
      await redis.quit();
      await store.close();
      process.exit(summary.skipped > 0 ? 2 : 0);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error('Replay failed:', err);
      process.exit(1);
    });
}
