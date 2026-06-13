import Redis from 'ioredis';
import { saleKeys } from '@flashsale/shared';
import { isMainModule } from '@flashsale/shared/node';
import { loadConsumerEnv } from './env.js';
import { createLogger, type ConsumerLogger } from './logger.js';
import { initStoreWithRetry, OrderStore } from './db.js';

/**
 * Boot hydration: make Postgres the recovery source for Redis.
 *
 * Redis runs AOF `everysec`, so a crash can rewind it up to ~1s — stock,
 * buyers, and the stream rewind *together*, so Redis alone never oversells.
 * The genuine oversell window is the seam between the stores: if the consumer
 * persisted order X to Postgres and Redis then rewinds past X, that stock
 * unit reappears in Redis and can be sold a second time — the ledger ends
 * with stock + 1 orders.
 *
 * This one-shot closes the window at boot, before workers admit traffic
 * (compose: `server`/`consumer` depend on `hydrate` completing):
 *
 *  1. `SADD` every persisted winner into the buyers set (idempotent — in the
 *     normal restart case Postgres buyers ⊆ Redis buyers and nothing changes).
 *  2. Recompute `stock = totalStock − SCARD(buyers)` in a Lua script, so the
 *     subtraction is atomic against a concurrently running `purchase.lua`.
 *
 * Correctness rests on purchase.lua's invariant that SADD and DECR happen
 * together: the buyers set's cardinality *is* the number of units taken.
 * Buyers lost from BOTH stores (accepted in the rewound second, never
 * persisted) are genuinely forgotten — their stock returns and they can
 * retry; that is the documented `everysec` trade-off (`appendfsync always`
 * closes it at a throughput cost).
 *
 * Reusing a saleId continues that sale: its Postgres orders are part of the
 * hydrated state. A truly fresh run needs a new saleId (or clearing the
 * sale's rows), otherwise prior winners are — correctly — restored.
 */

export interface HydrateReport {
  saleId: string;
  /** Winners restored from Postgres (orders rows for the sale). */
  persisted: number;
  buyersBefore: number;
  buyersAfter: number;
  stockAfter: number;
}

/**
 * stock = totalStock − SCARD(buyers), computed inside Redis so no concurrent
 * purchase can interleave between the read and the SET.
 * KEYS[1]=meta KEYS[2]=buyers KEYS[3]=stock
 */
const SET_STOCK_FROM_BUYERS = `
local total = tonumber(redis.call('HGET', KEYS[1], 'totalStock'))
if not total then return redis.error_reply('sale not seeded') end
local sold = redis.call('SCARD', KEYS[2])
local stock = total - sold
if stock < 0 then stock = 0 end
redis.call('SET', KEYS[3], stock)
return stock
`;

const SADD_BATCH = 500;

interface BuyerStore {
  listBuyers(saleId: string): Promise<string[]>;
}

export async function hydrateSale(
  redis: Redis,
  store: BuyerStore,
  saleId: string,
  log: ConsumerLogger,
): Promise<HydrateReport> {
  const k = saleKeys(saleId);

  // Fail closed: hydration derives stock from meta.totalStock, so the sale
  // must be seeded first (compose runs seed → hydrate → workers).
  const totalStock = await redis.hget(k.meta, 'totalStock');
  if (totalStock === null) {
    throw new Error(`sale "${saleId}" is not seeded — run the seed before hydrating`);
  }

  const buyersBefore = await redis.scard(k.buyers);
  const persistedBuyers = await store.listBuyers(saleId);
  for (let i = 0; i < persistedBuyers.length; i += SADD_BATCH) {
    await redis.sadd(k.buyers, ...persistedBuyers.slice(i, i + SADD_BATCH));
  }

  const stockAfter = (await redis.eval(
    SET_STOCK_FROM_BUYERS,
    3,
    k.meta,
    k.buyers,
    k.stock,
  )) as number;
  const buyersAfter = await redis.scard(k.buyers);

  const report: HydrateReport = {
    saleId,
    persisted: persistedBuyers.length,
    buyersBefore,
    buyersAfter,
    stockAfter,
  };
  if (buyersAfter > buyersBefore) {
    // Redis had forgotten winners that Postgres remembers — the exact
    // post-crash rewind this job exists to repair.
    log.warn(report, 'hydrate: restored persisted winners into Redis');
  } else {
    log.info(report, 'hydrate: Redis already consistent with the ledger');
  }
  if (persistedBuyers.length > Number(totalStock)) {
    log.error(report, 'ANOMALY: ledger holds more orders than total stock');
  }
  return report;
}

// CLI / one-shot compose entrypoint: `node dist/hydrate.js`.
if (isMainModule(import.meta.url)) {
  const env = loadConsumerEnv();
  const log = createLogger('hydrate', env.logLevel);
  const redis = new Redis(env.redisUrl);
  const store = new OrderStore(env.databaseUrl);

  const run = async (): Promise<void> => {
    await initStoreWithRetry(store, log);
    await hydrateSale(redis, store, env.saleId, log);
  };

  run()
    .then(async () => {
      await redis.quit();
      await store.close();
      process.exit(0);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error('Hydrate failed:', err);
      process.exit(1);
    });
}
