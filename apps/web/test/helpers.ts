import type { SaleStatus } from '@/lib/api';

/** A live, mid-window sale status payload; override fields per test. */
export function status(over: Partial<SaleStatus> = {}): SaleStatus {
  const now = Date.now();
  return {
    saleId: 'ss',
    productId: 'p1',
    status: 'active',
    startTime: new Date(now - 1000).toISOString(),
    endTime: new Date(now + 3_600_000).toISOString(),
    remaining: 5,
    totalStock: 10,
    serverTime: new Date(now).toISOString(),
    ...over,
  };
}
