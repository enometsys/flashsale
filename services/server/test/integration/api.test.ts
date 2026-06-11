import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { saleKeys } from '@flashsale/contracts';
import { seedSale } from '../../src/seed.js';
import { createRig, TEST_ADMIN_TOKEN, type TestRig } from '../helpers.js';

describe('sale API (integration)', () => {
  let rig: TestRig;

  beforeAll(async () => {
    rig = await createRig();
  });

  afterAll(async () => {
    await rig.cleanup();
  });

  beforeEach(async () => {
    await rig.seed({ totalStock: 3 });
  });

  it('reports active status with the full response shape', async () => {
    const res = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('active');
    expect(body.remaining).toBe(3);
    expect(body.totalStock).toBe(3);
    expect(body).toHaveProperty('startTime');
    expect(body).toHaveProperty('endTime');
    expect(body).toHaveProperty('serverTime');
  });

  it('purchases once, then is idempotent for the same user', async () => {
    const first = await rig.purchase('alice');
    expect(first.statusCode).toBe(200);
    expect(first.json().status).toBe('PURCHASED');

    const second = await rig.purchase('alice');
    expect(second.statusCode).toBe(200);
    expect(second.json().status).toBe('ALREADY_PURCHASED');

    // Stock decremented exactly once.
    const status = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(status.json().remaining).toBe(2);
  });

  it('returns 409 SOLD_OUT once stock is exhausted', async () => {
    for (const userId of ['ann', 'bob', 'cat']) {
      await rig.purchase(userId);
    }
    const res = await rig.purchase('dan');
    expect(res.statusCode).toBe(409);
    expect(res.json().status).toBe('SOLD_OUT');
  });

  it('requires a session to purchase (401 without a cookie)', async () => {
    const res = await rig.app.inject({ method: 'POST', url: '/api/sale/purchase' });
    expect(res.statusCode).toBe(401);
    expect(res.json().status).toBe('UNAUTHENTICATED');
  });

  it('requires a session to check secured (401 without a cookie)', async () => {
    const res = await rig.app.inject({ method: 'GET', url: '/api/sale/secured' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects an invalid identifier at the session-request endpoint', async () => {
    const missing = await rig.app.inject({
      method: 'POST',
      url: '/api/session/request',
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().status).toBe('INVALID_REQUEST');

    const blank = await rig.app.inject({
      method: 'POST',
      url: '/api/session/request',
      payload: { identifier: '   ' },
    });
    expect(blank.statusCode).toBe(400);

    const tooLong = await rig.app.inject({
      method: 'POST',
      url: '/api/session/request',
      payload: { identifier: 'x'.repeat(321) },
    });
    expect(tooLong.statusCode).toBe(400);
  });

  it('does not issue a session for an unverified identifier', async () => {
    // Request a code but verify with the wrong one — no cookie should be set.
    await rig.app.inject({
      method: 'POST',
      url: '/api/session/request',
      payload: { identifier: 'mallory' },
    });
    const bad = await rig.app.inject({
      method: 'POST',
      url: '/api/session/verify',
      payload: { identifier: 'mallory', code: '000000' },
    });
    expect(bad.statusCode).toBe(401);
    expect(bad.cookies.find((c) => c.name === 'session')).toBeUndefined();
  });

  it('caps verification attempts to thwart code brute force', async () => {
    await rig.app.inject({
      method: 'POST',
      url: '/api/session/request',
      payload: { identifier: 'brute' },
    });
    // Burn through the attempt cap with wrong codes (all from the same IP).
    for (let i = 0; i < 5; i++) {
      const res = await rig.app.inject({
        method: 'POST',
        url: '/api/session/verify',
        payload: { identifier: 'brute', code: String(i).padStart(6, '0') },
      });
      expect(res.statusCode).toBe(401);
    }
    // Even the *correct* code is now rejected until a new code is requested.
    // (Stored as `${nonce}:${code}` — the nonce keys the attempt counters.)
    const stored = await rig.redis.get('auth:verify:code:brute');
    expect(stored).toBeTruthy();
    const code = (stored as string).split(':')[1];
    const blocked = await rig.app.inject({
      method: 'POST',
      url: '/api/session/verify',
      payload: { identifier: 'brute', code },
    });
    expect(blocked.statusCode).toBe(401);
  });

  it('scopes the attempt cap per IP — a third party cannot lock the victim out', async () => {
    await rig.app.inject({
      method: 'POST',
      url: '/api/session/request',
      payload: { identifier: 'victim' },
    });
    // Attacker (different IP) burns five wrong attempts against the victim.
    for (let i = 0; i < 5; i++) {
      await rig.app.inject({
        method: 'POST',
        url: '/api/session/verify',
        payload: { identifier: 'victim', code: String(i).padStart(6, '0') },
        remoteAddress: '10.66.6.6',
      });
    }
    // The victim's own first attempt with the correct code still succeeds.
    const stored = await rig.redis.get('auth:verify:code:victim');
    const code = (stored as string).split(':')[1];
    const ok = await rig.app.inject({
      method: 'POST',
      url: '/api/session/verify',
      payload: { identifier: 'victim', code },
      remoteAddress: '192.168.1.50',
    });
    expect(ok.statusCode).toBe(200);
  });

  it('canonicalizes identifiers — case variants resolve to one buyer', async () => {
    const first = await rig.purchase('Alice@Example.com');
    expect(first.json().status).toBe('PURCHASED');

    const second = await rig.purchase('alice@example.com');
    expect(second.json().status).toBe('ALREADY_PURCHASED');

    // Exactly one unit consumed across both casings.
    const status = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(status.json().remaining).toBe(2);
  });

  it('a winner retrying after the sale ends still gets idempotent ALREADY_PURCHASED', async () => {
    const token = await rig.session('boundary-winner');
    const first = await rig.purchaseWithCookie(token);
    expect(first.json().status).toBe('PURCHASED');

    // Move the window into the past WITHOUT reseeding (buyers must survive).
    const now = Date.now();
    await rig.redis.hset(saleKeys(rig.saleId).meta, {
      startMs: now - 120_000,
      endMs: now - 60_000,
    });

    const retry = await rig.purchaseWithCookie(token);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().status).toBe('ALREADY_PURCHASED');

    // A non-winner is still rejected by the window check.
    const late = await rig.purchase('boundary-loser');
    expect(late.statusCode).toBe(403);
    expect(late.json().status).toBe('SALE_ENDED');
  });

  it('returns 400 INVALID_REQUEST (not 503) for malformed JSON', async () => {
    const res = await rig.app.inject({
      method: 'POST',
      url: '/api/session/request',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().status).toBe('INVALID_REQUEST');
  });

  it('logout clears the session cookie', async () => {
    const token = await rig.session('leaver');
    const res = await rig.app.inject({
      method: 'POST',
      url: '/api/session/logout',
      cookies: { session: token },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    const cleared = res.cookies.find((c) => c.name === 'session');
    expect(cleared?.value).toBe('');
    expect(cleared?.maxAge ?? 0).toBe(0);
  });

  it('seedSale refuses to overwrite a live sale unless forced', async () => {
    const cfg = {
      saleId: rig.saleId,
      productId: 'p1',
      totalStock: 99,
      startMs: Date.now() - 1_000,
      endMs: Date.now() + 3_600_000,
    };
    // The rig's sale (seeded in beforeEach) is live — an unforced seed skips.
    expect(await seedSale(rig.redis, cfg)).toBe('skipped');
    const status = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(status.json().totalStock).toBe(3); // untouched

    expect(await seedSale(rig.redis, cfg, { force: true, warn: () => {} })).toBe('seeded');
    const after = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(after.json().totalStock).toBe(99);
  });

  it('secured endpoint reflects purchase state', async () => {
    await rig.purchase('zoe');

    const won = await rig.secured('zoe');
    expect(won.json()).toEqual({ userId: 'zoe', secured: true });

    const lost = await rig.secured('nobody');
    expect(lost.json().secured).toBe(false);
  });

  it('enforces the sale window (not started / ended)', async () => {
    const now = Date.now();

    await rig.seed({ startMs: now + 60_000, endMs: now + 120_000 });
    const early = await rig.purchase('early');
    expect(early.statusCode).toBe(403);
    expect(early.json().status).toBe('SALE_NOT_STARTED');
    const upcoming = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(upcoming.json().status).toBe('upcoming');

    await rig.seed({ startMs: now - 120_000, endMs: now - 60_000 });
    const late = await rig.purchase('late');
    expect(late.statusCode).toBe(403);
    expect(late.json().status).toBe('SALE_ENDED');
    const ended = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(ended.json().status).toBe('ended');
  });

  it('admin reset requires the token and then restores state', async () => {
    await rig.purchase('alice');

    const noToken = await rig.app.inject({ method: 'POST', url: '/api/admin/reset' });
    expect(noToken.statusCode).toBe(401);

    const reset = await rig.app.inject({
      method: 'POST',
      url: '/api/admin/reset',
      headers: { 'x-admin-token': TEST_ADMIN_TOKEN },
    });
    expect(reset.json()).toEqual({ ok: true, totalStock: 3 });

    const status = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(status.json().remaining).toBe(3);
    const secured = await rig.secured('alice');
    expect(secured.json().secured).toBe(false);
  });

  it('health endpoint reports ok when Redis is reachable', async () => {
    const res = await rig.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });
});

describe('sale API — not seeded (fail closed)', () => {
  let rig: TestRig;

  beforeAll(async () => {
    // Deliberately do NOT seed.
    rig = await createRig();
  });

  afterAll(async () => {
    await rig.cleanup();
  });

  it('returns 503 SERVICE_UNAVAILABLE for status before the sale is seeded', async () => {
    const res = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('SERVICE_UNAVAILABLE');
  });

  it('returns 503 for a purchase before the sale is seeded', async () => {
    const res = await rig.purchase('alice');
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('SERVICE_UNAVAILABLE');
  });
});

describe('sale API — admin reset disabled', () => {
  let rig: TestRig;

  beforeAll(async () => {
    rig = await createRig({ adminResetEnabled: false });
    await rig.seed({ totalStock: 3 });
  });

  afterAll(async () => {
    await rig.cleanup();
  });

  it('does not register the reset route (404)', async () => {
    const res = await rig.app.inject({
      method: 'POST',
      url: '/api/admin/reset',
      headers: { 'x-admin-token': TEST_ADMIN_TOKEN },
    });
    expect(res.statusCode).toBe(404);
  });
});
