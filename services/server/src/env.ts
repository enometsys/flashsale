/** Centralised environment parsing for the server and seed script. */

export interface ServerEnv {
  redisUrl: string;
  saleId: string;
  port: number;
  host: string;
  adminResetEnabled: boolean;
}

export function loadServerEnv(env: NodeJS.ProcessEnv = process.env): ServerEnv {
  return {
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
    saleId: env.SALE_ID ?? 'ss-2026',
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '0.0.0.0',
    adminResetEnabled: (env.ADMIN_RESET_ENABLED ?? 'false').toLowerCase() === 'true',
  };
}
