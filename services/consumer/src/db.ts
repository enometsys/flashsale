import pg from 'pg';

const { Pool } = pg;

export interface OrderRecord {
  reservationId: string;
  userId: string;
  saleId: string;
  productId: string;
  reservedAtMs: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS orders (
  id              BIGSERIAL PRIMARY KEY,
  reservation_id  TEXT NOT NULL UNIQUE,
  user_id         TEXT NOT NULL,
  sale_id         TEXT NOT NULL,
  product_id      TEXT,
  reserved_at     TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Database-level backstop for the "one item per user" rule. The Lua script is
  -- the primary enforcement; this guarantees correctness even if a bug upstream
  -- ever let a second reservation through.
  UNIQUE (sale_id, user_id)
);
`;

export class OrderStore {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 10 });
  }

  async init(): Promise<void> {
    await this.pool.query(SCHEMA_SQL);
  }

  /**
   * Idempotent insert. `ON CONFLICT DO NOTHING` (untargeted) absorbs both a
   * duplicate `reservation_id` (at-least-once redelivery) and a duplicate
   * `(sale_id, user_id)`. Returns true if a new row was written.
   */
  async insertOrder(order: OrderRecord): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO orders (reservation_id, user_id, sale_id, product_id, reserved_at)
       VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0))
       ON CONFLICT DO NOTHING`,
      [order.reservationId, order.userId, order.saleId, order.productId, order.reservedAtMs],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async countOrders(saleId: string): Promise<number> {
    const res = await this.pool.query('SELECT COUNT(*)::int AS n FROM orders WHERE sale_id = $1', [
      saleId,
    ]);
    return res.rows[0]?.n ?? 0;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
