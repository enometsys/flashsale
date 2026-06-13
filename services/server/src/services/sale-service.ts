import { createHash } from 'node:crypto';
import {
  saleKeys,
  type SaleKeys,
  type SaleLifecycle,
  type SaleStatusResponse,
} from '@flashsale/shared';
import { mapLuaCode, type PurchaseOutcome } from '../purchase-mapping.js';
import type { PurchaseRedis } from '../redis.js';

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
  private readonly statusCacheMs: number;
  private statusCache: { payload: SaleStatusResponse; expiresAtMs: number } | null = null;

  constructor(
    private readonly redis: PurchaseRedis,
    private readonly saleId: string,
    opts: { statusCacheMs?: number } = {},
  ) {
    this.keys = saleKeys(saleId);
    this.statusCacheMs = opts.statusCacheMs ?? 0;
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

  /**
   * Lifecycle clock comes from Redis `TIME` (the clock the purchase Lua uses),
   * so status and purchase agree at the window edges. The per-worker
   * micro-cache (STATUS_CACHE_MS) bounds Redis reads under heavy polling;
   * staleness is fine because `remaining` is advisory. Injected `nowMs`
   * (tests) bypasses the cache.
   */
  async getStatus(nowMs?: number): Promise<SaleStatusResponse> {
    const cacheable = nowMs === undefined && this.statusCacheMs > 0;
    if (cacheable && this.statusCache && Date.now() < this.statusCache.expiresAtMs) {
      return this.statusCache.payload;
    }

    const [meta, stockRaw, now] = await Promise.all([
      this.loadMeta(),
      this.redis.get(this.keys.stock),
      nowMs !== undefined ? nowMs : this.redisNowMs(),
    ]);
    const remaining = Math.max(0, Number(stockRaw ?? 0));

    const payload: SaleStatusResponse = {
      saleId: meta.saleId,
      productId: meta.productId,
      status: deriveLifecycle(now, meta.startMs, meta.endMs),
      startTime: new Date(meta.startMs).toISOString(),
      endTime: new Date(meta.endMs).toISOString(),
      remaining,
      totalStock: meta.totalStock,
      serverTime: new Date(now).toISOString(),
    };
    if (cacheable) {
      this.statusCache = { payload, expiresAtMs: Date.now() + this.statusCacheMs };
    }
    return payload;
  }

  /** Redis `TIME` (seconds, microseconds) → epoch milliseconds. */
  private async redisNowMs(): Promise<number> {
    const [seconds, micros] = await this.redis.time();
    return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
  }

  /**
   * Reservation id is derived from (saleId, userId), not minted fresh, so a
   * retried purchase carries the same id and the consumer's
   * `ON CONFLICT (reservation_id)` makes the flow idempotent end to end.
   */
  private reservationId(userId: string): string {
    return createHash('sha256').update(`${this.saleId}\0${userId}`).digest('hex').slice(0, 32);
  }

  /**
   * Window read, dedup, decrement, and enqueue run inside one atomic Lua
   * script on Redis's own clock: no time-of-check/time-of-use gap, no
   * dependence on API replica clocks.
   */
  async purchase(userId: string): Promise<PurchaseOutcome> {
    const reservationId = this.reservationId(userId);
    const code = await this.redis.purchase(
      this.keys.stock,
      this.keys.buyers,
      this.keys.stream,
      this.keys.meta,
      userId,
      reservationId,
    );
    return mapLuaCode(Number(code));
  }

  async hasSecured(userId: string): Promise<boolean> {
    const member = await this.redis.sismember(this.keys.buyers, userId);
    return member === 1;
  }

  /**
   * Reset for repeatable stress runs: restore stock to the configured total,
   * clear buyers and the order stream, keep the window. Returns the pre-reset
   * stock for the audit log.
   */
  async reset(): Promise<{ totalStock: number; stockBefore: number }> {
    const meta = await this.loadMeta();
    const stockBefore = Number((await this.redis.get(this.keys.stock)) ?? 0);
    await this.redis
      .multi()
      .del(this.keys.buyers)
      .del(this.keys.stream)
      .set(this.keys.stock, meta.totalStock)
      .exec();
    // The wiped state must be visible immediately (stress setup polls status).
    this.statusCache = null;
    return { totalStock: meta.totalStock, stockBefore };
  }
}
