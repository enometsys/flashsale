import { bigserial, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';

/**
 * Single source of truth for the orders table. `npm run db:generate` emits the
 * SQL migration under `drizzle/` from this definition; `OrderStore.init()`
 * applies those migrations at boot. Edit here, regenerate — never hand-write DDL.
 */
export const orders = pgTable(
  'orders',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reservationId: text('reservation_id').notNull().unique(),
    userId: text('user_id').notNull(),
    saleId: text('sale_id').notNull(),
    productId: text('product_id'),
    reservedAt: timestamp('reserved_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    // Database-level backstop for the "one item per user" rule. The Lua script is
    // the primary enforcement; this guarantees correctness even if a bug upstream
    // ever let a second reservation through.
    unique().on(t.saleId, t.userId),
  ],
);
