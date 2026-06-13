-- IF NOT EXISTS: adopt a pre-existing dev `orders` table (its inline UNIQUE
-- constraints are functionally equivalent, only auto-named differently) since
-- drizzle's migrator does not retro-adopt tables created by the old boot DDL.
CREATE TABLE IF NOT EXISTS "orders" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"reservation_id" text NOT NULL,
	"user_id" text NOT NULL,
	"sale_id" text NOT NULL,
	"product_id" text,
	"reserved_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_reservation_id_unique" UNIQUE("reservation_id"),
	CONSTRAINT "orders_sale_id_user_id_unique" UNIQUE("sale_id","user_id")
);
