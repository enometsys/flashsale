import { describe, expect, it } from 'vitest';
import { loadServerEnv } from '../../src/env.js';
import { resolveSeedConfig } from '../../src/seed.js';

describe('loadServerEnv', () => {
  it('fails closed on malformed numeric env (a typo must not disable a protection)', () => {
    expect(() => loadServerEnv({ RATE_LIMIT_MAX: '6O' })).toThrow(/RATE_LIMIT_MAX/);
    expect(() => loadServerEnv({ MAX_INFLIGHT: 'abc' })).toThrow(/MAX_INFLIGHT/);
    expect(() => loadServerEnv({ PORT: 'http' })).toThrow(/PORT/);
  });

  it('treats empty strings as unset (compose `${VAR:-}` interpolation)', () => {
    const env = loadServerEnv({ RATE_LIMIT_MAX: '', MAX_INFLIGHT: '' });
    expect(env.maxInflight).toBe(0);
    expect(env.rateLimit && env.rateLimit.max).toBe(60);
  });

  it('parses per-route rate caps with documented defaults', () => {
    const env = loadServerEnv({ RATE_LIMIT_PURCHASE_MAX: '25' });
    expect(env.rateLimit && env.rateLimit.purchaseMax).toBe(25);
    expect(env.rateLimit && env.rateLimit.requestCodeMax).toBe(5);
    expect(env.rateLimit && env.rateLimit.verifyMax).toBe(20);
  });
});

describe('resolveSeedConfig', () => {
  it('rejects a malformed TOTAL_STOCK instead of seeding "NaN" into Redis', () => {
    expect(() => resolveSeedConfig({ TOTAL_STOCK: 'abc' })).toThrow(/TOTAL_STOCK/);
    expect(() => resolveSeedConfig({ TOTAL_STOCK: '-5' })).toThrow(/TOTAL_STOCK/);
    expect(() => resolveSeedConfig({ TOTAL_STOCK: '1.5' })).toThrow(/TOTAL_STOCK/);
  });

  it('treats empty SALE_START/SALE_END/TOTAL_STOCK as unset (compose `${VAR:-}`)', () => {
    const cfg = resolveSeedConfig({
      SALE_START: '',
      SALE_END: '',
      TOTAL_STOCK: '',
      SALE_DURATION_MS: '',
    });
    expect(cfg.totalStock).toBe(1000);
    expect(cfg.endMs - cfg.startMs).toBe(3_600_000);
  });

  it('honors explicit window overrides', () => {
    const cfg = resolveSeedConfig({
      SALE_START: '2026-06-11T00:00:00Z',
      SALE_END: '2026-06-11T01:00:00Z',
    });
    expect(cfg.startMs).toBe(Date.parse('2026-06-11T00:00:00Z'));
    expect(cfg.endMs).toBe(Date.parse('2026-06-11T01:00:00Z'));
  });
});
