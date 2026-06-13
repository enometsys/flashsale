import closeWithGrace from 'close-with-grace';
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
    maxEventLoopDelayMs: env.maxEventLoopDelayMs,
    maxHeapUsedBytes: env.maxHeapUsedBytes,
    secureCookies: env.secureCookies,
    statusCacheMs: env.statusCacheMs,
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

  // close-with-grace installs the signal/error listeners, enforces the delay as
  // a hard force-exit ceiling (a hung close on a dead Redis can't block forever),
  // and de-dupes a second signal. The callback keeps the original ordering:
  // app.close() drains in-flight requests and closes fastify, and its onClose
  // hook quits Redis afterwards.
  const closeListeners = closeWithGrace(
    { delay: SHUTDOWN_TIMEOUT_MS, logger: app.log },
    async ({ signal, err }) => {
      if (err) {
        app.log.error({ err }, 'shutting down after error');
      } else {
        app.log.info({ signal }, 'shutting down');
      }
      await app.close();
    },
  );
  // Let a clean app.close() (e.g. a test or listen failure) tear the listeners
  // back down instead of leaking process-level handlers.
  app.addHook('onClose', (_instance, done) => {
    closeListeners.uninstall();
    done();
  });

  await app.listen({ port: env.port, host: env.host });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Server failed to start:', err);
  process.exit(1);
});
