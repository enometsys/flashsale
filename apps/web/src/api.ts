// Client-facing API contract. Mirrors @flashsale/sdk; kept local so the SPA
// has no build-time coupling to the server package.

export type SaleLifecycle = 'upcoming' | 'active' | 'ended';

export type PurchaseResult =
  | 'PURCHASED'
  | 'ALREADY_PURCHASED'
  | 'SOLD_OUT'
  | 'SALE_ENDED'
  | 'SALE_NOT_STARTED'
  | 'INVALID_REQUEST'
  | 'UNAUTHENTICATED'
  | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE';

const PURCHASE_RESULTS = new Set<PurchaseResult>([
  'PURCHASED',
  'ALREADY_PURCHASED',
  'SOLD_OUT',
  'SALE_ENDED',
  'SALE_NOT_STARTED',
  'INVALID_REQUEST',
  'UNAUTHENTICATED',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
]);

export interface SaleStatus {
  saleId: string;
  productId: string;
  status: SaleLifecycle;
  startTime: string;
  endTime: string;
  remaining: number;
  totalStock: number;
  serverTime: string;
}

export interface SecuredResponse {
  userId: string;
  secured: boolean;
}

export async function fetchStatus(signal?: AbortSignal): Promise<SaleStatus> {
  const res = await fetch('/api/sale/status', { signal });
  if (!res.ok) throw new Error('status unavailable');
  return res.json() as Promise<SaleStatus>;
}

/** Identify: bind this browser to `userId` via a signed, HTTP-only session cookie. */
export async function createSession(userId: string, signal?: AbortSignal): Promise<void> {
  const res = await fetch('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId }),
    signal,
  });
  if (!res.ok) throw new Error('could not start session');
}

/**
 * Attempt a purchase. Identity comes from the session cookie, never the body.
 * The API encodes the outcome in the JSON body even for 4xx/409, so we parse
 * regardless of status code and validate the result is a known code.
 */
export async function attemptPurchase(): Promise<PurchaseResult> {
  const res = await fetch('/api/sale/purchase', { method: 'POST' });
  const data = (await res.json().catch(() => null)) as { status?: string } | null;
  if (data && typeof data.status === 'string' && PURCHASE_RESULTS.has(data.status as PurchaseResult)) {
    return data.status as PurchaseResult;
  }
  return 'SERVICE_UNAVAILABLE';
}

export async function checkSecured(signal?: AbortSignal): Promise<boolean> {
  const res = await fetch('/api/sale/secured', { signal });
  if (!res.ok) throw new Error('secured check failed');
  const data = (await res.json()) as SecuredResponse;
  return data.secured;
}
