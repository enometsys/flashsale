import { buildApp } from './app.js';
import { createRedis } from './redis.js';
import { loadServerEnv } from './env.js';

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
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
  });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    await redis.quit();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: env.port, host: env.host });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Server failed to start:', err);
  process.exit(1);
});
