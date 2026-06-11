/** Centralised environment parsing for the server and seed script. */

const DEV_SESSION_SECRET = 'dev-insecure-session-secret-change-me-0123456789';
/** HS256 keys must be at least the hash size (32 bytes) to resist brute force. */
const MIN_SESSION_SECRET_BYTES = 32;

export interface RateLimitConfig {
  max: number;
  timeWindow: string;
  /**
   * Tighter per-route caps layered on the hot endpoints (purchase, and the two
   * identity endpoints — the anti-churn throttles). Defaults are applied at the
   * route layer and documented in docs/api-spec.md.
   */
  purchaseMax?: number;
  requestCodeMax?: number;
  verifyMax?: number;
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
  /**
   * How many proxy hops to trust when deriving the client IP for rate limiting.
   * A *number* (hop count) is spoof-safe: with a single edge proxy (nginx),
   * `1` makes Fastify ignore any client-supplied `X-Forwarded-For` and key on
   * the real connecting IP. `true` (trust the whole chain) is spoofable and
   * should not be used behind an internet-facing proxy.
   */
  trustProxy: boolean | number;
  /** Mark session cookies `Secure` (only when actually served over HTTPS). */
  secureCookies: boolean;
  /** Per-IP rate limit, or `false` to disable (e.g. single-source load tests). */
  rateLimit: RateLimitConfig | false;
  /** Max concurrent in-flight requests per worker before shedding `503 BUSY` (0 disables). */
  maxInflight: number;
  /**
   * Return verification codes to the client instead of delivering them out of
   * band — a mock stand-in for email/SMS. Defaults on outside production; with a
   * real provider wired this MUST be false so codes stay secret.
   */
  authRevealCodes: boolean;
  /** Pino log level for the Fastify logger. */
  logLevel: string;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value.toLowerCase() === 'true';
}

/**
 * Parse a numeric env var, failing CLOSED on garbage. A typo like
 * `RATE_LIMIT_MAX=6O` must abort boot, not coerce to `NaN` and silently
 * disable the protection it configures (NaN comparisons are always false).
 * Empty string is treated as unset (compose `${VAR:-}` interpolation).
 */
function num(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${name} must be a number, got "${value}"`);
  }
  return parsed;
}

/**
 * Parse the proxy-trust setting. A numeric hop count is spoof-safe and is the
 * default (`1` = one edge proxy). `true`/`false` are accepted for explicit
 * opt-in/out, but `true` is spoofable and warned against in the docs.
 */
function parseTrustProxy(value: string | undefined): boolean | number {
  if (value === undefined) return 1;
  const lower = value.trim().toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  const hops = Number(value);
  return Number.isInteger(hops) && hops >= 0 ? hops : 1;
}

export function loadServerEnv(env: NodeJS.ProcessEnv = process.env): ServerEnv {
  const isProd = env.NODE_ENV === 'production';
  const rateMax = num('RATE_LIMIT_MAX', env.RATE_LIMIT_MAX, 60);
  const sessionSecret = env.SESSION_SECRET ?? DEV_SESSION_SECRET;
  if (isProd) {
    if (sessionSecret === DEV_SESSION_SECRET) {
      throw new Error('SESSION_SECRET must be set in production');
    }
    if (Buffer.byteLength(sessionSecret, 'utf8') < MIN_SESSION_SECRET_BYTES) {
      throw new Error(
        `SESSION_SECRET must be at least ${MIN_SESSION_SECRET_BYTES} bytes in production ` +
          '(generate one with `openssl rand -base64 32`)',
      );
    }
  }

  // The admin token guards a sale-wiping endpoint; in production it gets the
  // same strength floor as the session secret (one header resets the sale).
  const adminResetEnabled = bool(env.ADMIN_RESET_ENABLED, false);
  const adminToken = env.ADMIN_TOKEN ?? '';
  if (
    isProd &&
    adminResetEnabled &&
    Buffer.byteLength(adminToken, 'utf8') < MIN_SESSION_SECRET_BYTES
  ) {
    throw new Error(
      `ADMIN_TOKEN must be at least ${MIN_SESSION_SECRET_BYTES} bytes when the reset endpoint ` +
        'is enabled in production (generate one with `openssl rand -hex 32`)',
    );
  }

  const corsOrigins = (env.CORS_ORIGIN ?? 'http://localhost:5173,http://localhost:8080')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (isProd && (corsOrigins.length === 0 || corsOrigins.includes('*'))) {
    throw new Error(
      'CORS_ORIGIN must be an explicit allowlist (no "*") in production, ' +
        'because credentials are enabled',
    );
  }

  return {
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
    saleId: env.SALE_ID ?? 'ss-2026',
    port: num('PORT', env.PORT, 3000),
    host: env.HOST ?? '0.0.0.0',
    adminResetEnabled,
    adminToken,
    sessionSecret,
    corsOrigins,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    secureCookies: bool(env.SECURE_COOKIES, false),
    // Mock code delivery: on by default outside production (no email provider).
    authRevealCodes: bool(env.AUTH_REVEAL_CODES, !isProd),
    // max <= 0 disables rate limiting.
    rateLimit:
      rateMax > 0
        ? {
            max: rateMax,
            timeWindow: env.RATE_LIMIT_WINDOW ?? '1 minute',
            purchaseMax: num('RATE_LIMIT_PURCHASE_MAX', env.RATE_LIMIT_PURCHASE_MAX, 10),
            requestCodeMax: num('RATE_LIMIT_REQUEST_MAX', env.RATE_LIMIT_REQUEST_MAX, 5),
            verifyMax: num('RATE_LIMIT_VERIFY_MAX', env.RATE_LIMIT_VERIFY_MAX, 20),
          }
        : false,
    // 0 disables load shedding (default off; set per-worker capacity in prod).
    maxInflight: num('MAX_INFLIGHT', env.MAX_INFLIGHT, 0),
    logLevel: env.LOG_LEVEL ?? 'info',
  };
}
