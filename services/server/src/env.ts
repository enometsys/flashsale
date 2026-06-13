/** Centralised environment parsing for the server and seed script. */

import { z } from 'zod';

const DEV_SESSION_SECRET = 'dev-insecure-session-secret-change-me-0123456789';
/** HS256 keys must be at least the hash size (32 bytes) to resist brute force. */
const MIN_SESSION_SECRET_BYTES = 32;

export interface RateLimitConfig {
  max: number;
  timeWindow: string;
  /**
   * Tighter per-route caps layered on the hot endpoints (purchase, and the
   * session endpoint — the anti-churn throttle). Defaults are applied at the
   * route layer and documented in docs/api-spec.md.
   */
  purchaseMax?: number;
  sessionMax?: number;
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
  /** Event-loop lag (ms) at which a worker sheds `503 BUSY` (0 disables). */
  maxEventLoopDelayMs: number;
  /** Heap-used ceiling (bytes) at which a worker sheds `503 BUSY` (0 disables). */
  maxHeapUsedBytes: number;
  /**
   * Per-worker TTL for the status micro-cache. Bounds Redis reads from status
   * polling regardless of client count; `remaining` is advisory so ≤300ms of
   * staleness is harmless. 0 disables.
   */
  statusCacheMs: number;
  /** Pino log level for the Fastify logger. */
  logLevel: string;
}

/**
 * `z.coerce.number()` reads `""` as `0` (Number('') === 0), but a blank env var
 * from compose `${VAR:-}` interpolation means "unset" — it must take the schema
 * default, not collapse to zero. Pre-empt that by treating empty/whitespace as
 * undefined before coercion runs.
 */
const blankAsUndefined = (v: unknown): unknown =>
  typeof v === 'string' && v.trim() === '' ? undefined : v;

/**
 * Numeric env var that fails CLOSED on garbage. A typo like `RATE_LIMIT_MAX=6O`
 * must abort boot, not coerce to `NaN` and silently disable the protection it
 * configures (NaN comparisons are always false). `z.coerce.number()` rejects
 * non-numeric strings, and `.int()` rejects fractional values.
 */
const intEnv = (fallback: number) =>
  z.preprocess(blankAsUndefined, z.coerce.number().int().nonnegative().default(fallback));

/**
 * Parse the proxy-trust setting. A numeric hop count is spoof-safe and is the
 * default (`1` = one edge proxy). `true`/`false` are accepted for explicit
 * opt-in/out, but `true` is spoofable and warned against in the docs. Anything
 * unparseable falls back to a single hop rather than failing boot.
 */
function parseTrustProxy(value: string | undefined): boolean | number {
  if (value === undefined) return 1;
  const lower = value.trim().toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  const hops = Number(value);
  return Number.isInteger(hops) && hops >= 0 ? hops : 1;
}

const boolEnv = (fallback: boolean) =>
  z.preprocess(
    (v) => (typeof v === 'string' ? v.toLowerCase() === 'true' : v),
    z.boolean().default(fallback),
  );

const csvEnv = (fallback: string) =>
  z.preprocess(
    (v) => v ?? fallback,
    z.string().transform((s) =>
      s
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  );

const schema = z
  .object({
    NODE_ENV: z.string().optional(),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    SALE_ID: z.string().default('ss-2026'),
    PORT: z.preprocess(blankAsUndefined, z.coerce.number().int().positive().default(3000)),
    HOST: z.string().default('0.0.0.0'),
    ADMIN_RESET_ENABLED: boolEnv(false),
    ADMIN_TOKEN: z.string().default(''),
    SESSION_SECRET: z.string().default(DEV_SESSION_SECRET),
    CORS_ORIGIN: csvEnv('http://localhost:5173,http://localhost:8080'),
    TRUST_PROXY: z.string().optional(),
    SECURE_COOKIES: boolEnv(false),
    RATE_LIMIT_MAX: intEnv(60),
    RATE_LIMIT_WINDOW: z.string().default('1 minute'),
    RATE_LIMIT_PURCHASE_MAX: intEnv(10),
    RATE_LIMIT_SESSION_MAX: intEnv(10),
    MAX_EVENT_LOOP_DELAY_MS: intEnv(0),
    MAX_HEAP_USED_BYTES: intEnv(0),
    STATUS_CACHE_MS: intEnv(300),
    LOG_LEVEL: z.string().default('info'),
  })
  // Production-only secret-strength floors. A weak SESSION_SECRET (or ADMIN_TOKEN
  // guarding the sale-wiping reset endpoint) is a dev convenience that must never
  // ship: one known JWT key or one guessed header resets the sale. Kept as a
  // superRefine so the var name lands in the issue path for a clear boot error.
  .superRefine((v, ctx) => {
    if (v.NODE_ENV !== 'production') return;

    if (v.SESSION_SECRET === DEV_SESSION_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_SECRET'],
        message: 'SESSION_SECRET must be set in production',
      });
    } else if (Buffer.byteLength(v.SESSION_SECRET, 'utf8') < MIN_SESSION_SECRET_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['SESSION_SECRET'],
        message:
          `SESSION_SECRET must be at least ${MIN_SESSION_SECRET_BYTES} bytes in production ` +
          '(generate one with `openssl rand -base64 32`)',
      });
    }

    if (
      v.ADMIN_RESET_ENABLED &&
      Buffer.byteLength(v.ADMIN_TOKEN, 'utf8') < MIN_SESSION_SECRET_BYTES
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_TOKEN'],
        message:
          `ADMIN_TOKEN must be at least ${MIN_SESSION_SECRET_BYTES} bytes when the reset endpoint ` +
          'is enabled in production (generate one with `openssl rand -hex 32`)',
      });
    }

    if (v.CORS_ORIGIN.length === 0 || v.CORS_ORIGIN.includes('*')) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGIN'],
        message:
          'CORS_ORIGIN must be an explicit allowlist (no "*") in production, ' +
          'because credentials are enabled',
      });
    }
  });

export function loadServerEnv(env: NodeJS.ProcessEnv = process.env): ServerEnv {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Surface the offending var name(s) in the boot error: zod puts the env key
    // on `issue.path`, so `PORT: must be a positive number` is actionable.
    const detail = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid server environment — ${detail}`);
  }
  const v = parsed.data;

  const rateMax = v.RATE_LIMIT_MAX;
  return {
    redisUrl: v.REDIS_URL,
    saleId: v.SALE_ID,
    port: v.PORT,
    host: v.HOST,
    adminResetEnabled: v.ADMIN_RESET_ENABLED,
    adminToken: v.ADMIN_TOKEN,
    sessionSecret: v.SESSION_SECRET,
    corsOrigins: v.CORS_ORIGIN,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    secureCookies: v.SECURE_COOKIES,
    // max <= 0 disables rate limiting.
    rateLimit:
      rateMax > 0
        ? {
            max: rateMax,
            timeWindow: v.RATE_LIMIT_WINDOW,
            purchaseMax: v.RATE_LIMIT_PURCHASE_MAX,
            sessionMax: v.RATE_LIMIT_SESSION_MAX,
          }
        : false,
    // 0 disables load shedding (default off; set per-worker thresholds in prod).
    maxEventLoopDelayMs: v.MAX_EVENT_LOOP_DELAY_MS,
    maxHeapUsedBytes: v.MAX_HEAP_USED_BYTES,
    statusCacheMs: v.STATUS_CACHE_MS,
    logLevel: v.LOG_LEVEL,
  };
}
