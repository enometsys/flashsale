import Redis from 'ioredis';
import { saleKeys } from '@flashsale/contracts';
import { OrderStore } from './db.js';

/**
 * Reconciliation backstop.
 *
 * Redis records every winner in the buyers set the instant the purchase commits;
 * the consumer then drains the order stream into Postgres asynchronously. In the
 * steady state Postgres should hold exactly one row per buyer. This job compares
 * the two so drift is *detected* rather than silently tolerated:
 *
 *  - `pending > 0`  — buyers not yet in Postgres. Healthy if the consumer is just
 *                     lagging; a persistent non-zero value means orders were lost
 *                     (e.g. the ≤1s AOF `everysec` window on a Redis crash, or a
 *                     stream entry trimmed before persistence).
 *  - `anomaly`      — more rows in Postgres than buyers in Redis. Impossible
 *                     without a bug or out-of-band write; always investigate.
 *
 * Run as a one-shot (`npm run -w @flashsale/consumer reconcile`) from cron, or
 * call {@link reconcile} from a scheduler. Detection here; replay/repair is a
 * deliberate follow-up (see docs/architecture.md).
 */

export interface ReconcileReport {
  saleId: string;
  /** Distinct winners recorded in Redis (the source of truth for "who won"). */
  buyers: number;
  /** Orders durably written to Postgres. */
  persisted: number;
  /** Buyers not yet persisted; >= 0 is consumer lag, should converge to 0. */
  pending: number;
  /** persisted > buyers — should never happen. */
  anomaly: boolean;
}

interface CountableStore {
  countOrders(saleId: string): Promise<number>;
}

interface BuyersRedis {
  scard(key: string): Promise<number>;
}

export async function reconcile(
  redis: BuyersRedis,
  store: CountableStore,
  saleId: string,
): Promise<ReconcileReport> {
  const k = saleKeys(saleId);
  const [buyers, persisted] = await Promise.all([redis.scard(k.buyers), store.countOrders(saleId)]);
  return {
    saleId,
    buyers,
    persisted,
    pending: buyers - persisted,
    anomaly: persisted > buyers,
  };
}

function log(report: ReconcileReport): void {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ ts: new Date().toISOString(), msg: 'reconcile', ...report }));
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  const store = new OrderStore(
    process.env.DATABASE_URL ?? 'postgres://flashsale:flashsale@localhost:5432/flashsale',
  );
  const saleId = process.env.SALE_ID ?? 'ss-2026';

  store
    .init()
    .then(() => reconcile(redis, store, saleId))
    .then(async (report) => {
      log(report);
      await redis.quit();
      await store.close();
      // Non-zero exit on a true anomaly so a cron/CI invocation can alert.
      process.exit(report.anomaly ? 1 : 0);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error('Reconcile failed:', err);
      process.exit(1);
    });
}
