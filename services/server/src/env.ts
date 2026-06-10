/** Centralised environment parsing for the server and seed script. */

const DEV_SESSION_SECRET = 'dev-insecure-session-secret-change-me-0123456789';

export interface RateLimitConfig {
  max: number;
  timeWindow: string;
}

export interface ServerEnv {
  redisUrl: string;
  saleId: string;
  port: number;
  host: string;
  /** Reset endpoint is registered only when true (defaults false). */
  adminResetEnabled: boolean;
  /** Shared secret required (via `X-Admin-Token`) to call the reset endpoint. */
  adminToken: string;
  /** Secret used to sign session JWT cookies. */
  sessionSecret: string;
  /** Allowed CORS origins; `*` reflects any origin (dev only). */
  corsOrigins: string[];
  /** Trust `X-Forwarded-For` from the proxy so rate limiting keys on the real IP. */
  trustProxy: boolean;
  /** Mark session cookies `Secure` (only when actually served over HTTPS). */
  secureCookies: boolean;
  /** Per-IP rate limit, or `false` to disable (e.g. single-source load tests). */
  rateLimit: RateLimitConfig | false;
  /** Max concurrent in-flight requests per worker before shedding `503 BUSY` (0 disables). */
  maxInflight: number;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value.toLowerCase() === 'true';
}

export function loadServerEnv(env: NodeJS.ProcessEnv = process.env): ServerEnv {
  const rateMax = Number(env.RATE_LIMIT_MAX ?? 60);
  const sessionSecret = env.SESSION_SECRET ?? DEV_SESSION_SECRET;
  if (sessionSecret === DEV_SESSION_SECRET && env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET must be set in production');
  }

  return {
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
    saleId: env.SALE_ID ?? 'ss-2026',
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '0.0.0.0',
    adminResetEnabled: bool(env.ADMIN_RESET_ENABLED, false),
    adminToken: env.ADMIN_TOKEN ?? '',
    sessionSecret,
    corsOrigins: (env.CORS_ORIGIN ?? 'http://localhost:5173,http://localhost:8080')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    trustProxy: bool(env.TRUST_PROXY, true),
    secureCookies: bool(env.SECURE_COOKIES, false),
    // max <= 0 disables rate limiting.
    rateLimit: rateMax > 0 ? { max: rateMax, timeWindow: env.RATE_LIMIT_WINDOW ?? '1 minute' } : false,
    // 0 disables load shedding (default off; set per-worker capacity in prod).
    maxInflight: Number(env.MAX_INFLIGHT ?? 0),
  };
}
