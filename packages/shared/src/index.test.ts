import { describe, expect, it } from 'vitest';
import { ApiStatus, DEFAULTS, saleKeys, STREAM_FIELDS } from './index.js';

// ---- saleKeys ----

describe('saleKeys', () => {
  const SALE_ID = 'ss-2026';
  const keys = saleKeys(SALE_ID);

  it('returns all four expected keys for a sample sale id', () => {
    expect(keys).toEqual({
      meta: 'sale:{ss-2026}:meta',
      stock: 'sale:{ss-2026}:stock',
      buyers: 'sale:{ss-2026}:buyers',
      stream: 'sale:{ss-2026}:orders',
    });
  });

  it('every key for one sale contains the same {saleId} hash-tag substring', () => {
    const tag = `{${SALE_ID}}`;
    for (const k of Object.values(keys)) {
      expect(k).toContain(tag);
    }
  });

  it('all keys for one sale share exactly the same hash-tag', () => {
    // Extract the {...} fragment from each key and assert they are all equal.
    const tags = Object.values(keys).map((k) => {
      const m = k.match(/\{[^}]+\}/);
      if (!m) throw new Error(`No hash-tag in key: ${k}`);
      return m[0];
    });
    const first = tags[0];
    for (const tag of tags) {
      expect(tag).toBe(first);
    }
  });

  it('distinct sale ids produce distinct hash-tags', () => {
    const a = saleKeys('sale-a');
    const b = saleKeys('sale-b');
    const tagOf = (k: string) => k.match(/\{[^}]+\}/)?.[0];
    expect(tagOf(a.meta)).toBe('{sale-a}');
    expect(tagOf(b.meta)).toBe('{sale-b}');
    expect(tagOf(a.meta)).not.toBe(tagOf(b.meta));
  });

  it('stream key ends with :orders (producer–consumer contract)', () => {
    expect(keys.stream).toMatch(/:orders$/);
  });
});

// ---- STREAM_FIELDS ----

describe('STREAM_FIELDS', () => {
  it('exposes exactly the four expected field names', () => {
    expect(STREAM_FIELDS).toEqual({
      user: 'user',
      rid: 'rid',
      ts: 'ts',
      product: 'product',
    });
  });

  it('each field name is its own value (self-describing)', () => {
    for (const [key, value] of Object.entries(STREAM_FIELDS)) {
      expect(value).toBe(key);
    }
  });
});

// ---- ApiStatus ----

describe('ApiStatus', () => {
  it('purchase-outcome values are stable strings', () => {
    expect(ApiStatus.PURCHASED).toBe('PURCHASED');
    expect(ApiStatus.ALREADY_PURCHASED).toBe('ALREADY_PURCHASED');
    expect(ApiStatus.SOLD_OUT).toBe('SOLD_OUT');
    expect(ApiStatus.SALE_ENDED).toBe('SALE_ENDED');
    expect(ApiStatus.SALE_NOT_STARTED).toBe('SALE_NOT_STARTED');
  });

  it('transport-level error values are stable strings', () => {
    expect(ApiStatus.INVALID_REQUEST).toBe('INVALID_REQUEST');
    expect(ApiStatus.UNAUTHENTICATED).toBe('UNAUTHENTICATED');
    expect(ApiStatus.RATE_LIMITED).toBe('RATE_LIMITED');
    expect(ApiStatus.BUSY).toBe('BUSY');
    expect(ApiStatus.SERVICE_UNAVAILABLE).toBe('SERVICE_UNAVAILABLE');
  });

  it('enum has exactly ten members (adding one here forces a deliberate review)', () => {
    // Object.keys on a string enum returns the names only (no reverse mappings).
    const names = Object.keys(ApiStatus);
    expect(names).toHaveLength(10);
  });
});

// ---- DEFAULTS ----

describe('DEFAULTS', () => {
  it('ships a non-empty default saleId, redisUrl, and databaseUrl', () => {
    expect(DEFAULTS.saleId).toBe('ss-2026');
    expect(DEFAULTS.redisUrl).toMatch(/^redis:\/\//);
    expect(DEFAULTS.databaseUrl).toMatch(/^postgres:\/\//);
  });
});
