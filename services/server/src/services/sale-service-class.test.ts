import { describe, expect, it, vi } from 'vitest';
import { SaleService, SaleNotSeededError } from './sale-service.js';
import { saleKeys } from '@flashsale/shared';
import type { PurchaseRedis } from '../redis.js';

const SALE_ID = 'svc-test';
const keys = saleKeys(SALE_ID);

function metaHash(over: Record<string, string> = {}): Record<string, string> {
  return {
    saleId: SALE_ID,
    productId: 'p1',
    totalStock: '5',
    startMs: '1000',
    endMs: '2000',
    ...over,
  };
}

function mockRedis(over: Partial<Record<string, unknown>> = {}): PurchaseRedis {
  const exec = vi.fn().mockResolvedValue([]);
  const chain = { del: vi.fn(), set: vi.fn(), exec };
  chain.del.mockReturnValue(chain);
  chain.set.mockReturnValue(chain);
  return {
    hgetall: vi.fn().mockResolvedValue(metaHash()),
    get: vi.fn().mockResolvedValue('5'),
    purchase: vi.fn().mockResolvedValue(0),
    sismember: vi.fn().mockResolvedValue(1),
    multi: vi.fn().mockReturnValue(chain),
    // Redis TIME reply: [seconds, microseconds] — 1500ms, mid-window.
    time: vi.fn().mockResolvedValue(['1', '500000']),
    ...over,
  } as unknown as PurchaseRedis;
}

describe('SaleService', () => {
  it('micro-cache: serves repeat status reads without re-hitting Redis inside the TTL', async () => {
    const redis = mockRedis();
    const svc = new SaleService(redis, SALE_ID, { statusCacheMs: 5_000 });
    const first = await svc.getStatus();
    const second = await svc.getStatus();
    expect(second).toEqual(first);
    // One Redis round per TTL window, not per poller.
    expect(redis.hgetall).toHaveBeenCalledTimes(1);
    expect(redis.time).toHaveBeenCalledTimes(1);
  });

  it('micro-cache: an injected clock (tests) and a disabled TTL both bypass the cache', async () => {
    const redis = mockRedis();
    const svc = new SaleService(redis, SALE_ID); // statusCacheMs defaults to 0
    await svc.getStatus();
    await svc.getStatus(1_500);
    await svc.getStatus();
    expect(redis.hgetall).toHaveBeenCalledTimes(3);
  });

  it('micro-cache: reset invalidates so the wiped state is immediately visible', async () => {
    const redis = mockRedis();
    const svc = new SaleService(redis, SALE_ID, { statusCacheMs: 5_000 });
    await svc.getStatus();
    await svc.reset();
    await svc.getStatus();
    expect(redis.hgetall).toHaveBeenCalledTimes(3); // status, reset's meta load, status again
  });

  it('getStatus derives lifecycle and clamps remaining to >= 0', async () => {
    const redis = mockRedis({ get: vi.fn().mockResolvedValue('-3') });
    const svc = new SaleService(redis, SALE_ID);
    const status = await svc.getStatus(1_500);
    expect(status.status).toBe('active');
    expect(status.remaining).toBe(0); // clamped from -3
    expect(status.totalStock).toBe(5);
    expect(status.startTime).toBe(new Date(1000).toISOString());
  });

  it('getStatus derives the lifecycle clock from Redis TIME when not injected', async () => {
    const redis = mockRedis(); // time → 1500ms, inside the 1000–2000 window
    const svc = new SaleService(redis, SALE_ID);
    const status = await svc.getStatus();
    expect(redis.time).toHaveBeenCalled();
    expect(status.status).toBe('active');
    expect(status.serverTime).toBe(new Date(1_500).toISOString());
  });

  it('purchase passes the four keys + userId + reservationId to the Lua command in order', async () => {
    const redis = mockRedis();
    const svc = new SaleService(redis, SALE_ID);
    const outcome = await svc.purchase('alice');

    expect(outcome.result).toBe('PURCHASED');
    expect(redis.purchase).toHaveBeenCalledTimes(1);
    const args = (redis.purchase as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(args[0]).toBe(keys.stock);
    expect(args[1]).toBe(keys.buyers);
    expect(args[2]).toBe(keys.stream);
    expect(args[3]).toBe(keys.meta);
    expect(args[4]).toBe('alice');
    expect(typeof args[5]).toBe('string'); // reservationId
  });

  it('derives a stable reservationId per user so retries are idempotent', async () => {
    const redis = mockRedis();
    const svc = new SaleService(redis, SALE_ID);
    await svc.purchase('alice');
    await svc.purchase('alice');
    const calls = (redis.purchase as ReturnType<typeof vi.fn>).mock.calls;
    // Same user → same reservation id on every attempt...
    expect(calls[0][5]).toBe(calls[1][5]);
    // ...but different users get distinct ids.
    await svc.purchase('bob');
    expect(calls[2][5]).not.toBe(calls[0][5]);
  });

  it('purchase does not read metadata on the hot path (the Lua script does)', async () => {
    const redis = mockRedis();
    const svc = new SaleService(redis, SALE_ID);
    await svc.purchase('alice');
    expect(redis.hgetall).not.toHaveBeenCalled();
  });

  it('hasSecured reflects SISMEMBER', async () => {
    const yes = new SaleService(mockRedis({ sismember: vi.fn().mockResolvedValue(1) }), SALE_ID);
    const no = new SaleService(mockRedis({ sismember: vi.fn().mockResolvedValue(0) }), SALE_ID);
    expect(await yes.hasSecured('a')).toBe(true);
    expect(await no.hasSecured('a')).toBe(false);
  });

  it('reset restores stock to the configured total', async () => {
    const redis = mockRedis();
    const svc = new SaleService(redis, SALE_ID);
    const res = await svc.reset();
    expect(res.totalStock).toBe(5);
  });

  it('throws SaleNotSeededError when metadata is absent', async () => {
    const redis = mockRedis({ hgetall: vi.fn().mockResolvedValue({}) });
    const svc = new SaleService(redis, SALE_ID);
    await expect(svc.getStatus()).rejects.toBeInstanceOf(SaleNotSeededError);
  });
});
