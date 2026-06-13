import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { createRedis } from './redis.js';

/**
 * Emit docs/openapi.json from the live route schemas. CI regenerates the file
 * and fails on `git diff` — the committed spec can never drift from the code.
 * Usage: `npm run -w @flashsale/server openapi [outfile]`.
 */
async function main(): Promise<void> {
  // lazyConnect: the spec is derived from route registration only — no Redis
  // command is ever issued, so no Redis needs to be running.
  const redis = createRedis('redis://localhost:6379', { lazyConnect: true });
  const app = buildApp({
    redis,
    saleId: 'spec',
    // Include the (normally disabled) admin route so the spec documents it.
    adminResetEnabled: true,
    adminToken: 'spec-only',
    sessionSecret: 'spec-only-secret',
    rateLimit: false,
  });
  await app.ready();

  const out =
    process.argv[2] ?? fileURLToPath(new URL('../../../docs/openapi.json', import.meta.url));
  writeFileSync(out, JSON.stringify(app.swagger(), null, 2) + '\n');
  // eslint-disable-next-line no-console
  console.log(`OpenAPI spec written to ${out}`);

  await app.close();
  redis.disconnect();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('OpenAPI generation failed:', err);
  process.exit(1);
});
