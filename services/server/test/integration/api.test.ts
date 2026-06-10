import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRig, type TestRig } from '../helpers.js';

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

  it('reports active status with remaining stock', async () => {
    const res = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('active');
    expect(body.remaining).toBe(3);
    expect(body.totalStock).toBe(3);
  });

  it('purchases once, then is idempotent for the same user', async () => {
    const first = await rig.app.inject({
      method: 'POST',
      url: '/api/sale/purchase',
      payload: { userId: 'alice' },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().status).toBe('PURCHASED');

    const second = await rig.app.inject({
      method: 'POST',
      url: '/api/sale/purchase',
      payload: { userId: 'alice' },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().status).toBe('ALREADY_PURCHASED');

    // Stock decremented exactly once.
    const status = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(status.json().remaining).toBe(2);
  });

  it('returns 409 SOLD_OUT once stock is exhausted', async () => {
    for (const userId of ['a', 'b', 'c']) {
      await rig.app.inject({ method: 'POST', url: '/api/sale/purchase', payload: { userId } });
    }
    const res = await rig.app.inject({
      method: 'POST',
      url: '/api/sale/purchase',
      payload: { userId: 'd' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().status).toBe('SOLD_OUT');
  });

  it('returns 400 INVALID_REQUEST for a missing userId', async () => {
    const res = await rig.app.inject({ method: 'POST', url: '/api/sale/purchase', payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().status).toBe('INVALID_REQUEST');
  });

  it('secured endpoint reflects purchase state', async () => {
    await rig.app.inject({ method: 'POST', url: '/api/sale/purchase', payload: { userId: 'zoe' } });

    const won = await rig.app.inject({ method: 'GET', url: '/api/sale/secured?userId=zoe' });
    expect(won.json()).toEqual({ userId: 'zoe', secured: true });

    const lost = await rig.app.inject({ method: 'GET', url: '/api/sale/secured?userId=nobody' });
    expect(lost.json().secured).toBe(false);
  });

  it('enforces the sale window (not started / ended)', async () => {
    const now = Date.now();

    await rig.seed({ startMs: now + 60_000, endMs: now + 120_000 });
    const early = await rig.app.inject({
      method: 'POST',
      url: '/api/sale/purchase',
      payload: { userId: 'early' },
    });
    expect(early.statusCode).toBe(403);
    expect(early.json().status).toBe('SALE_NOT_STARTED');

    await rig.seed({ startMs: now - 120_000, endMs: now - 60_000 });
    const late = await rig.app.inject({
      method: 'POST',
      url: '/api/sale/purchase',
      payload: { userId: 'late' },
    });
    expect(late.statusCode).toBe(403);
    expect(late.json().status).toBe('SALE_ENDED');
  });

  it('admin reset restores stock and clears buyers', async () => {
    await rig.app.inject({ method: 'POST', url: '/api/sale/purchase', payload: { userId: 'alice' } });
    const reset = await rig.app.inject({ method: 'POST', url: '/api/admin/reset' });
    expect(reset.json()).toEqual({ ok: true, totalStock: 3 });

    const status = await rig.app.inject({ method: 'GET', url: '/api/sale/status' });
    expect(status.json().remaining).toBe(3);
    const secured = await rig.app.inject({ method: 'GET', url: '/api/sale/secured?userId=alice' });
    expect(secured.json().secured).toBe(false);
  });
});
