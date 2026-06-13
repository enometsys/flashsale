import { hostname } from 'node:os';
import { z } from 'zod';
import { DEFAULTS } from '@flashsale/shared';

/**
 * Centralised environment parsing for the consumer and its CLIs (reconcile,
 * replay-dlq) — the consumer-side mirror of the server's `loadServerEnv`.
 * Everything downstream takes this object (or a context built from it), so
 * tests inject config instead of mutating `process.env` before import.
 */
export interface ConsumerEnv {
  redisUrl: string;
  databaseUrl: string;
  saleId: string;
  /** Consumer-group name on the orders stream. */
  group: string;
  /** This instance's name within the group (defaults to the hostname). */
  consumerName: string;
  /** Pending entries idle for at least this long are eligible for reclaim. */
  reclaimIdleMs: number;
  /**
   * After this many failed deliveries an entry is considered poison and
   * dead-lettered. Deliberately generous: every reclaim cycle (by ANY replica)
   * bumps the counter, so a short Postgres outage must not be able to walk
   * valid orders over the threshold. Genuine poison still converges — and
   * permanent-class DB errors are dead-lettered immediately regardless.
   */
  maxDeliveries: number;
  /**
   * Run the Redis↔Postgres reconciliation check from inside the consumer loop
   * every this-many ms (0 disables). Boot hydration repairs drift at startup;
   * this detects it continuously while running, instead of relying on an
   * operator to remember the one-shot CLI.
   */
  reconcileIntervalMs: number;
  /** Touched once per loop; a Docker HEALTHCHECK fails it stale (wedged loop). */
  heartbeatFile: string;
  logLevel: string;
}

/**
 * Coerce a numeric env var, failing CLOSED on garbage (see server env.ts). A
 * typo must abort boot, not coerce to `NaN` and silently disable the protection
 * it configures. Empty string is treated as unset (compose `${VAR:-}`), so
 * `.default` applies. The thrown error names the offending var.
 */
function numeric(fallback: number) {
  return z
    .string()
    .default(String(fallback))
    .transform((s, ctx) => {
      // Empty string is treated as unset (compose `${VAR:-}` interpolation).
      if (s.trim() === '') return fallback;
      const parsed = Number(s);
      if (!Number.isFinite(parsed)) {
        ctx.addIssue({ code: 'custom', message: `must be a number, got "${s}"` });
        return z.NEVER;
      }
      return parsed;
    });
}

/** Treat unset/empty as the fallback; otherwise pass the trimmed string through. */
function str(fallback: string) {
  return z
    .string()
    .transform((s) => (s.trim() === '' ? fallback : s))
    .default(fallback);
}

const schema = z.object({
  REDIS_URL: str(DEFAULTS.redisUrl),
  DATABASE_URL: str(DEFAULTS.databaseUrl),
  SALE_ID: str(DEFAULTS.saleId),
  CONSUMER_GROUP: str('order-writers'),
  // Resolved to hostname() below when unset/blank — done per-call (not at
  // module load) so it tracks the actual container the consumer runs in. A
  // blank value (compose `${VAR:-}`) must fall back, not become an empty name.
  CONSUMER_NAME: z
    .string()
    .optional()
    .transform((s) => (s && s.trim() !== '' ? s : undefined)),
  RECLAIM_IDLE_MS: numeric(30_000),
  MAX_DELIVERIES: numeric(20),
  RECONCILE_INTERVAL_MS: numeric(30_000),
  HEARTBEAT_FILE: str('/tmp/consumer-alive'),
  LOG_LEVEL: str('info'),
});

export function loadConsumerEnv(env: NodeJS.ProcessEnv = process.env): ConsumerEnv {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Name the offending var(s) in the message so a bad value aborts boot loudly.
    const detail = result.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ');
    throw new Error(detail);
  }
  const v = result.data;
  return {
    redisUrl: v.REDIS_URL,
    databaseUrl: v.DATABASE_URL,
    saleId: v.SALE_ID,
    group: v.CONSUMER_GROUP,
    consumerName: v.CONSUMER_NAME ?? hostname(),
    reclaimIdleMs: v.RECLAIM_IDLE_MS,
    maxDeliveries: v.MAX_DELIVERIES,
    reconcileIntervalMs: v.RECONCILE_INTERVAL_MS,
    heartbeatFile: v.HEARTBEAT_FILE,
    logLevel: v.LOG_LEVEL,
  };
}
