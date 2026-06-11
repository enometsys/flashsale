import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { createRedis, type PurchaseRedis } from '../src/redis.js';
import { seedSale, type SeedConfig } from '../src/seed.js';
import { buildApp } from '../src/app.js';
import { saleKeys } from '@flashsale/contracts';
import type { RateLimitConfig } from '../src/env.js';

export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
export const TEST_ADMIN_TOKEN = 'test-admin-token';

/**
 * Probe Redis once so suites can skip (rather than hard-fail) when no Redis is
 * reachable — e.g. a contributor running `npm test` without `infra:up`.
 */
export async function redisReachable(): Promise<boolean> {
  const probe = createRedis(REDIS_URL);
  try {
    await probe.ping();
    return true;
  } catch {
    return false;
  } finally {
    await probe.quit().catch(() => {});
  }
}

export interface TestRig {
  redis: PurchaseRedis;
  app: FastifyInstance;
  saleId: string;
  seed: (cfg: Partial<SeedConfig>) => Promise<void>;
  /** Run the request→verify flow for `userId` and return its session cookie token. */
  session: (userId: string) => Promise<string>;
  /** Attempt a purchase reusing an already-established session cookie. */
  purchaseWithCookie: (token: string) => Promise<LightMyRequestResponse>;
  /** Identify as `userId` then attempt a purchase (cookie-authenticated). */
  purchase: (userId: string) => Promise<LightMyRequestResponse>;
  /** Identify as `userId` then check secured state. */
  secured: (userId: string) => Promise<LightMyRequestResponse>;
  cleanup: () => Promise<void>;
}

interface RigOptions {
  adminResetEnabled?: boolean;
  /** Enable per-IP rate limiting (off by default so floods aren't throttled). */
  rateLimit?: RateLimitConfig | false;
  /** Override the session-signing secret (for cross-secret rejection tests). */
  sessionSecret?: string;
}

/** Spin up an in-process app + Redis client bound to an isolated, random sale id. */
export async function createRig(opts: RigOptions = {}): Promise<TestRig> {
  const saleId = `test-${randomUUID()}`;
  const redis = createRedis(REDIS_URL);
  const app = buildApp({
    redis,
    saleId,
    adminResetEnabled: opts.adminResetEnabled ?? true,
    adminToken: TEST_ADMIN_TOKEN,
    sessionSecret: opts.sessionSecret ?? 'test-session-secret',
    // Rate limiting off by default so the stress test's flood isn't throttled.
    rateLimit: opts.rateLimit ?? false,
    // Reveal verification codes so tests can complete the request→verify flow.
    authRevealCodes: true,
    logger: false,
  });
  await app.ready();

  const seed = async (cfg: Partial<SeedConfig>): Promise<void> => {
    const now = Date.now();
    // force: tests re-seed mid-sale constantly; the live-sale guard is for ops.
    await seedSale(
      redis,
      {
        saleId,
        productId: 'p1',
        totalStock: 3,
        startMs: now - 1_000,
        endMs: now + 3_600_000,
        ...cfg,
      },
      { force: true, warn: () => {} },
    );
  };

  const session = async (userId: string): Promise<string> => {
    const requested = await app.inject({
      method: 'POST',
      url: '/api/session/request',
      payload: { identifier: userId },
    });
    const { code } = requested.json() as { code?: string };
    if (!code) {
      throw new Error(`no verification code (status ${requested.statusCode}): ${requested.body}`);
    }
    const verified = await app.inject({
      method: 'POST',
      url: '/api/session/verify',
      payload: { identifier: userId, code },
    });
    const cookie = verified.cookies.find((c) => c.name === 'session');
    if (!cookie) {
      throw new Error(`no session cookie (status ${verified.statusCode}): ${verified.body}`);
    }
    return cookie.value;
  };

  const purchaseWithCookie = (token: string): Promise<LightMyRequestResponse> =>
    app.inject({
      method: 'POST',
      url: '/api/sale/purchase',
      cookies: { session: token },
    });

  const purchase = async (userId: string): Promise<LightMyRequestResponse> => {
    const token = await session(userId);
    return purchaseWithCookie(token);
  };

  const secured = async (userId: string): Promise<LightMyRequestResponse> => {
    const token = await session(userId);
    return app.inject({
      method: 'GET',
      url: '/api/sale/secured',
      cookies: { session: token },
    });
  };

  const cleanup = async (): Promise<void> => {
    const k = saleKeys(saleId);
    await redis.del(k.meta, k.stock, k.buyers, k.stream);
    await app.close();
    await redis.quit();
  };

  return { redis, app, saleId, seed, session, purchaseWithCookie, purchase, secured, cleanup };
}
