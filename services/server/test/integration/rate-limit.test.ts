import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRig, redisReachable, type TestRig } from '../helpers.js';

const HAS_REDIS = await redisReachable();

/** A fresh, unique client IP so each run gets its own rate-limit bucket. */
function uniqueIp(): string {
  const b = randomBytes(3);
  return `10.${b[0]}.${b[1]}.${b[2] || 1}`;
}

describe.skipIf(!HAS_REDIS)('rate limiting (integration)', () => {
  let rig: TestRig;

  beforeAll(async () => {
    rig = await createRig({ rateLimit: { max: 3, timeWindow: '1 minute' } });
    await rig.seed({ totalStock: 5 });
  });

  afterAll(async () => {
    await rig.cleanup();
  });

  it('returns 429 RATE_LIMITED once the per-IP cap is exceeded', async () => {
    const remoteAddress = uniqueIp();
    const req = { method: 'GET' as const, url: '/api/sale/status', remoteAddress };

    for (let i = 0; i < 3; i++) {
      const ok = await rig.app.inject(req);
      expect(ok.statusCode).toBe(200);
    }

    const blocked = await rig.app.inject(req);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().status).toBe('RATE_LIMITED');
  });

  it('keys the limit per IP — a different client is unaffected', async () => {
    const a = uniqueIp();
    for (let i = 0; i < 4; i++)
      await rig.app.inject({ method: 'GET', url: '/api/sale/status', remoteAddress: a });
    const aBlocked = await rig.app.inject({
      method: 'GET',
      url: '/api/sale/status',
      remoteAddress: a,
    });
    expect(aBlocked.statusCode).toBe(429);

    // A separate IP still gets its full allowance.
    const b = uniqueIp();
    const bOk = await rig.app.inject({ method: 'GET', url: '/api/sale/status', remoteAddress: b });
    expect(bOk.statusCode).toBe(200);
  });
});
