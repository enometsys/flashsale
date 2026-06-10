import { randomUUID } from 'node:crypto';
import {
  mapLuaCode,
  PurchaseResult,
  type PurchaseOutcome,
  type SaleLifecycle,
  type SaleStatusResponse,
} from '@flashsale/sdk';
import type { PurchaseRedis } from '../redis.js';
import { saleKeys, type SaleKeys } from '../keys.js';

/** Thrown when the sale has not been seeded into Redis yet. */
export class SaleNotSeededError extends Error {
  constructor(saleId: string) {
    super(`Sale "${saleId}" has not been seeded`);
    this.name = 'SaleNotSeededError';
  }
}

interface SaleMeta {
  saleId: string;
  productId: string;
  totalStock: number;
  startMs: number;
  endMs: number;
}

/** Pure helper: derive the lifecycle from the clock and window. Unit-tested directly. */
export function deriveLifecycle(nowMs: number, startMs: number, endMs: number): SaleLifecycle {
  if (nowMs < startMs) return 'upcoming';
  if (nowMs > endMs) return 'ended';
  return 'active';
}

export class SaleService {
  private readonly keys: SaleKeys;

  constructor(
    private readonly redis: PurchaseRedis,
    private readonly saleId: string,
  ) {
    this.keys = saleKeys(saleId);
  }

  private async loadMeta(): Promise<SaleMeta> {
    const raw = await this.redis.hgetall(this.keys.meta);
    if (!raw || Object.keys(raw).length === 0) {
      throw new SaleNotSeededError(this.saleId);
    }
    return {
      saleId: raw.saleId,
      productId: raw.productId,
      totalStock: Number(raw.totalStock),
      startMs: Number(raw.startMs),
      endMs: Number(raw.endMs),
    };
  }

  async getStatus(nowMs: number = Date.now()): Promise<SaleStatusResponse> {
    const [meta, stockRaw] = await Promise.all([
      this.loadMeta(),
      this.redis.get(this.keys.stock),
    ]);
    const remaining = Math.max(0, Number(stockRaw ?? 0));

    return {
      saleId: meta.saleId,
      productId: meta.productId,
      status: deriveLifecycle(nowMs, meta.startMs, meta.endMs),
      startTime: new Date(meta.startMs).toISOString(),
      endTime: new Date(meta.endMs).toISOString(),
      remaining,
      totalStock: meta.totalStock,
      serverTime: new Date(nowMs).toISOString(),
    };
  }

  /**
   * Attempt a purchase. The window check lives inside the Lua script too (not
   * just here) so there is no time-of-check/time-of-use gap between reading the
   * status and decrementing stock.
   */
  async purchase(userId: string, nowMs: number = Date.now()): Promise<PurchaseOutcome> {
    const meta = await this.loadMeta();
    const reservationId = randomUUID();

    const code = await this.redis.purchase(
      this.keys.stock,
      this.keys.buyers,
      this.keys.stream,
      userId,
      nowMs,
      meta.startMs,
      meta.endMs,
      reservationId,
      meta.productId,
    );

    return mapLuaCode(Number(code));
  }

  async hasSecured(userId: string): Promise<boolean> {
    const member = await this.redis.sismember(this.keys.buyers, userId);
    return member === 1;
  }

  /**
   * Reset the sale for repeatable stress runs: restore the stock counter to the
   * configured total and clear the buyers set and order stream. Preserves the
   * configured window.
   */
  async reset(): Promise<{ totalStock: number }> {
    const meta = await this.loadMeta();
    await this.redis
      .multi()
      .del(this.keys.buyers)
      .del(this.keys.stream)
      .set(this.keys.stock, meta.totalStock)
      .exec();
    return { totalStock: meta.totalStock };
  }
}

export { PurchaseResult };
