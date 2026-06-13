import { describe, expect, it } from 'vitest';
import { loadServerEnv } from './env.js';
import { resolveSeedConfig } from './seed.js';

describe('loadServerEnv', () => {
  it('fails closed on malformed numeric env (a typo must not disable a protection)', () => {
    expect(() => loadServerEnv({ RATE_LIMIT_MAX: '6O' })).toThrow(/RATE_LIMIT_MAX/);
    expect(() => loadServerEnv({ MAX_EVENT_LOOP_DELAY_MS: 'abc' })).toThrow(
      /MAX_EVENT_LOOP_DELAY_MS/,
    );
    expect(() => loadServerEnv({ PORT: 'http' })).toThrow(/PORT/);
  });

  it('treats empty strings as unset (compose `${VAR:-}` interpolation)', () => {
    const env = loadServerEnv({ RATE_LIMIT_MAX: '', MAX_EVENT_LOOP_DELAY_MS: '' });
    expect(env.maxEventLoopDelayMs).toBe(0);
    expect(env.rateLimit && env.rateLimit.max).toBe(60);
  });

  it('parses per-route rate caps with documented defaults', () => {
    const env = loadServerEnv({ RATE_LIMIT_PURCHASE_MAX: '25' });
    expect(env.rateLimit && env.rateLimit.purchaseMax).toBe(25);
    expect(env.rateLimit && env.rateLimit.sessionMax).toBe(10);
  });

  it('parses the under-pressure shed thresholds (0 disables)', () => {
    expect(loadServerEnv({}).maxEventLoopDelayMs).toBe(0);
    expect(loadServerEnv({}).maxHeapUsedBytes).toBe(0);
    const env = loadServerEnv({ MAX_EVENT_LOOP_DELAY_MS: '500', MAX_HEAP_USED_BYTES: '1048576' });
    expect(env.maxEventLoopDelayMs).toBe(500);
    expect(env.maxHeapUsedBytes).toBe(1_048_576);
  });

  it('enforces SESSION_SECRET strength only in production (var name in the error)', () => {
    // Dev default sails through outside production.
    expect(() => loadServerEnv({ NODE_ENV: 'development' })).not.toThrow();
    // In production the committed dev secret is rejected by name.
    expect(() => loadServerEnv({ NODE_ENV: 'production' })).toThrow(/SESSION_SECRET/);
    // A too-short explicit secret is also rejected.
    expect(() =>
      loadServerEnv({
        NODE_ENV: 'production',
        SESSION_SECRET: 'short',
        CORS_ORIGIN: 'https://x.io',
      }),
    ).toThrow(/SESSION_SECRET/);
    // A 32-byte secret with an explicit CORS allowlist boots.
    expect(() =>
      loadServerEnv({
        NODE_ENV: 'production',
        SESSION_SECRET: 'a'.repeat(32),
        CORS_ORIGIN: 'https://x.io',
      }),
    ).not.toThrow();
  });

  it('enforces ADMIN_TOKEN strength in production only when the reset endpoint is on', () => {
    const base = {
      NODE_ENV: 'production',
      SESSION_SECRET: 'a'.repeat(32),
      CORS_ORIGIN: 'https://x.io',
    };
    // Reset disabled: a weak/empty token is fine.
    expect(() => loadServerEnv(base)).not.toThrow();
    // Reset enabled with a weak token: rejected by name.
    expect(() =>
      loadServerEnv({ ...base, ADMIN_RESET_ENABLED: 'true', ADMIN_TOKEN: 'weak' }),
    ).toThrow(/ADMIN_TOKEN/);
    expect(() =>
      loadServerEnv({ ...base, ADMIN_RESET_ENABLED: 'true', ADMIN_TOKEN: 'b'.repeat(32) }),
    ).not.toThrow();
  });

  it('rejects a wildcard/empty CORS allowlist in production', () => {
    const base = { NODE_ENV: 'production', SESSION_SECRET: 'a'.repeat(32) };
    expect(() => loadServerEnv({ ...base, CORS_ORIGIN: '*' })).toThrow(/CORS_ORIGIN/);
    expect(() => loadServerEnv({ ...base, CORS_ORIGIN: '' })).toThrow(/CORS_ORIGIN/);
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
