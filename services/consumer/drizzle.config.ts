import { defineConfig } from 'drizzle-kit';

/**
 * Offline migration generation only (`drizzle-kit generate` diffs the schema
 * against the existing migrations — no DB connection needed). `OrderStore.init()`
 * applies the emitted SQL at boot via drizzle's node-postgres migrator.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './drizzle',
});
