import { buildApp } from './app.js';
import { createRedis } from './redis.js';
import { loadServerEnv } from './env.js';

/** Hard ceiling on graceful shutdown before the process force-exits. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  const env = loadServerEnv();
  const redis = createRedis(env.redisUrl);

  const app = buildApp({
    redis,
    saleId: env.saleId,
    adminResetEnabled: env.adminResetEnabled,
    adminToken: env.adminToken,
    sessionSecret: env.sessionSecret,
    corsOrigins: env.corsOrigins,
    trustProxy: env.trustProxy,
    rateLimit: env.rateLimit,
    maxInflight: env.maxInflight,
    secureCookies: env.secureCookies,
    authRevealCodes: env.authRevealCodes,
    logger: { level: env.logLevel },
  });

  // Tie the Redis client's lifecycle to the app's: `app.close()` drains in-flight
  // requests first (forceCloseConnections: 'idle'), then this hook closes the
  // connection — nothing can race a request against a closing client. Registered
  // here rather than in buildApp because tests own their clients (helpers.ts
  // quits the same client in cleanup; a buildApp hook would double-quit).
  app.addHook('onClose', async () => {
    await redis.quit().catch(() => redis.disconnect());
  });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    // A hung close (stuck connection, dead Redis) must not block SIGTERM forever.
    const force = setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS);
    force.unref();
    await app.close();
    process.exit(0);
  };
  // `once` so a second signal can't re-enter shutdown concurrently — with the
  // listener consumed, Node's default handler terminates immediately instead.
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: env.port, host: env.host });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Server failed to start:', err);
  process.exit(1);
});
