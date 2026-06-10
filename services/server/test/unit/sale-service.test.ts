import { describe, expect, it } from 'vitest';
import { PurchaseResult } from '@flashsale/contracts';
import { mapLuaCode, PurchaseLuaCode } from '../../src/purchase-mapping.js';
import { deriveLifecycle } from '../../src/services/sale-service.js';

describe('deriveLifecycle', () => {
  const start = 1_000;
  const end = 2_000;

  it('is upcoming before the window', () => {
    expect(deriveLifecycle(999, start, end)).toBe('upcoming');
  });

  it('is active at the start boundary', () => {
    expect(deriveLifecycle(start, start, end)).toBe('active');
  });

  it('is active within the window', () => {
    expect(deriveLifecycle(1_500, start, end)).toBe('active');
  });

  it('is active at the end boundary', () => {
    expect(deriveLifecycle(end, start, end)).toBe('active');
  });

  it('is ended after the window', () => {
    expect(deriveLifecycle(2_001, start, end)).toBe('ended');
  });
});

describe('mapLuaCode', () => {
  it('maps SUCCESS to PURCHASED 200', () => {
    expect(mapLuaCode(PurchaseLuaCode.SUCCESS)).toEqual({
      result: PurchaseResult.PURCHASED,
      httpStatus: 200,
    });
  });

  it('maps ALREADY_PURCHASED to 200 (idempotent)', () => {
    expect(mapLuaCode(PurchaseLuaCode.ALREADY_PURCHASED)).toEqual({
      result: PurchaseResult.ALREADY_PURCHASED,
      httpStatus: 200,
    });
  });

  it('maps SOLD_OUT to 409', () => {
    expect(mapLuaCode(PurchaseLuaCode.SOLD_OUT)).toEqual({
      result: PurchaseResult.SOLD_OUT,
      httpStatus: 409,
    });
  });

  it('maps window codes to 403', () => {
    expect(mapLuaCode(PurchaseLuaCode.SALE_ENDED).httpStatus).toBe(403);
    expect(mapLuaCode(PurchaseLuaCode.SALE_NOT_STARTED).httpStatus).toBe(403);
  });

  it('maps unknown codes to 503', () => {
    expect(mapLuaCode(99)).toEqual({
      result: PurchaseResult.SERVICE_UNAVAILABLE,
      httpStatus: 503,
    });
  });
});
