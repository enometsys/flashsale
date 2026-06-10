import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { createRedis, type PurchaseRedis } from '../src/redis.js';
import { seedSale, type SeedConfig } from '../src/seed.js';
import { buildApp } from '../src/app.js';
import { saleKeys } from '../src/keys.js';

export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
export const TEST_ADMIN_TOKEN = 'test-admin-token';

export interface TestRig {
  redis: PurchaseRedis;
  app: FastifyInstance;
  saleId: string;
  seed: (cfg: Partial<SeedConfig>) => Promise<void>;
  /** Establish a session for `userId` and return its cookie token. */
  session: (userId: string) => Promise<string>;
  /** Identify as `userId` then attempt a purchase (cookie-authenticated). */
  purchase: (userId: string) => Promise<LightMyRequestResponse>;
  /** Identify as `userId` then check secured state. */
  secured: (userId: string) => Promise<LightMyRequestResponse>;
  cleanup: () => Promise<void>;
}

interface RigOptions {
  adminResetEnabled?: boolean;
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
    sessionSecret: 'test-session-secret',
    // Rate limiting off so the stress test's flood isn't throttled.
    rateLimit: false,
    logger: false,
  });
  await app.ready();

  const seed = async (cfg: Partial<SeedConfig>): Promise<void> => {
    const now = Date.now();
    await seedSale(redis, {
      saleId,
      productId: 'p1',
      totalStock: 3,
      startMs: now - 1_000,
      endMs: now + 3_600_000,
      ...cfg,
    });
  };

  const session = async (userId: string): Promise<string> => {
    const res = await app.inject({ method: 'POST', url: '/api/session', payload: { userId } });
    const cookie = res.cookies.find((c) => c.name === 'session');
    if (!cookie) {
      throw new Error(`no session cookie (status ${res.statusCode}): ${res.body}`);
    }
    return cookie.value;
  };

  const purchase = async (userId: string): Promise<LightMyRequestResponse> => {
    const token = await session(userId);
    return app.inject({
      method: 'POST',
      url: '/api/sale/purchase',
      cookies: { session: token },
    });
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

  return { redis, app, saleId, seed, session, purchase, secured, cleanup };
}
