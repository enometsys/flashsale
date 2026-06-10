import { PurchaseResult } from '@flashsale/contracts';

/**
 * Server-internal mapping between the atomic `purchase.lua` return codes and the
 * client-facing {@link PurchaseResult} + HTTP status. This lives in the server
 * (not the shared contracts package) because only the server runs the Lua script
 * and knows its numeric codes — clients only ever see the string `PurchaseResult`.
 */

/** Integer codes returned by `purchase.lua`. */
export const PurchaseLuaCode = {
  SUCCESS: 0,
  ALREADY_PURCHASED: 1,
  SOLD_OUT: -1,
  SALE_ENDED: -2,
  SALE_NOT_STARTED: -3,
  NOT_SEEDED: -4,
} as const;

export type PurchaseLuaCode = (typeof PurchaseLuaCode)[keyof typeof PurchaseLuaCode];

export interface PurchaseOutcome {
  result: PurchaseResult;
  /** HTTP status the server should respond with for this outcome. */
  httpStatus: number;
}

/**
 * Map a raw Lua return code to the client-facing result + HTTP status.
 *
 * `ALREADY_PURCHASED` is intentionally a 2xx: from the user's perspective they
 * already hold the item, so a retried request is a safe, idempotent success.
 * `SOLD_OUT` is 409 Conflict (the resource state prevents the action).
 */
export function mapLuaCode(code: number): PurchaseOutcome {
  switch (code) {
    case PurchaseLuaCode.SUCCESS:
      return { result: PurchaseResult.PURCHASED, httpStatus: 200 };
    case PurchaseLuaCode.ALREADY_PURCHASED:
      return { result: PurchaseResult.ALREADY_PURCHASED, httpStatus: 200 };
    case PurchaseLuaCode.SOLD_OUT:
      return { result: PurchaseResult.SOLD_OUT, httpStatus: 409 };
    case PurchaseLuaCode.SALE_ENDED:
      return { result: PurchaseResult.SALE_ENDED, httpStatus: 403 };
    case PurchaseLuaCode.SALE_NOT_STARTED:
      return { result: PurchaseResult.SALE_NOT_STARTED, httpStatus: 403 };
    case PurchaseLuaCode.NOT_SEEDED:
      // The sale isn't loaded into Redis — fail closed, same as a missing dependency.
      return { result: PurchaseResult.SERVICE_UNAVAILABLE, httpStatus: 503 };
    default:
      // Unknown code — treat as a server-side problem rather than silently
      // reporting success.
      return { result: PurchaseResult.SERVICE_UNAVAILABLE, httpStatus: 503 };
  }
}
