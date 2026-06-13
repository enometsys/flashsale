import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { count, eq } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { orders } from './schema.js';

const { Pool } = pg;

export interface OrderRecord {
  reservationId: string;
  userId: string;
  saleId: string;
  productId: string;
  reservedAtMs: number;
}

export type InsertResult = 'inserted' | 'duplicate_reservation' | 'duplicate_user';

/**
 * Generated migrations live at the package root (`drizzle/`), one level up from
 * the compiled module — `src/db.ts` in dev (tsx) and `dist/db.js` in prod.
 * Resolving relative to this module (not `process.cwd()`) means migrate() finds
 * them no matter what directory the process is launched from.
 */
const MIGRATIONS_FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..', 'drizzle');

/**
 * Innermost SQLSTATE/driver code in the cause chain (drizzle wraps the
 * pg.DatabaseError on `.cause`; tolerate wrapped and bare errors).
 */
function dbErrorCode(err: unknown): string | undefined {
  for (let e = err; e instanceof Error; e = e.cause as Error) {
    const code = (e as { code?: string }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/**
 * Callers classify failures by `.code` (isPermanentDbError in index.ts), so
 * rethrow the unwrapped pg error rather than drizzle's wrapper.
 */
function unwrapDbError(err: unknown): unknown {
  let e = err;
  while (e instanceof Error && e.cause instanceof Error) e = e.cause;
  return e;
}

export class OrderStore {
  private readonly pool: pg.Pool;
  private readonly db: NodePgDatabase;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 10 });
    this.db = drizzle({ client: this.pool });
  }

  /**
   * Apply pending migrations. drizzle's migrator records applied migrations in
   * its own `drizzle.__drizzle_migrations` table and runs each migration in a
   * transaction. It does NOT take an advisory lock, so when replicas race the
   * `CREATE TABLE IF NOT EXISTS` in 0000 (and the bookkeeping
   * `CREATE TABLE IF NOT EXISTS`) keep the run idempotent — a duplicate apply is
   * harmless rather than an error.
   */
  async init(): Promise<void> {
    try {
      await migrate(this.db, { migrationsFolder: MIGRATIONS_FOLDER });
    } catch (err) {
      throw unwrapDbError(err);
    }
  }

  /**
   * Idempotent insert targeted on `reservation_id`:
   *  - `inserted`: new order
   *  - `duplicate_reservation`: benign at-least-once redelivery
   *  - `duplicate_user`: a different reservation for an already-winning
   *    (sale_id, user_id) — upstream dedup should make this impossible
   */
  async insertOrder(order: OrderRecord): Promise<InsertResult> {
    try {
      const rows = await this.db
        .insert(orders)
        .values({
          reservationId: order.reservationId,
          userId: order.userId,
          saleId: order.saleId,
          productId: order.productId,
          reservedAt: new Date(order.reservedAtMs),
        })
        .onConflictDoNothing({ target: orders.reservationId })
        .returning({ id: orders.id });
      return rows.length > 0 ? 'inserted' : 'duplicate_reservation';
    } catch (err) {
      // 23505 = unique_violation; here it can only be the (sale_id, user_id) backstop.
      if (dbErrorCode(err) === '23505') {
        return 'duplicate_user';
      }
      throw unwrapDbError(err);
    }
  }

  async countOrders(saleId: string): Promise<number> {
    try {
      const rows = await this.db
        .select({ n: count() })
        .from(orders)
        .where(eq(orders.saleId, saleId));
      return rows[0]?.n ?? 0;
    } catch (err) {
      throw unwrapDbError(err);
    }
  }

  /** Every persisted winner for a sale — the recovery source for boot hydration. */
  async listBuyers(saleId: string): Promise<string[]> {
    try {
      const rows = await this.db
        .select({ userId: orders.userId })
        .from(orders)
        .where(eq(orders.saleId, saleId));
      return rows.map((r) => r.userId);
    } catch (err) {
      throw unwrapDbError(err);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * Retry schema init until Postgres is reachable (compose start ordering).
 * One place for the policy so the consumer and the hydrator can't drift.
 */
export async function initStoreWithRetry(
  store: Pick<OrderStore, 'init'>,
  log: { info(obj: object, msg: string): void },
  attempts = 30,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await store.init();
      return;
    } catch (err) {
      if (attempt >= attempts) throw err;
      log.info({ attempt }, 'waiting for postgres');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
