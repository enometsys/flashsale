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
  | 'SERVICE_UNAVAILABLE';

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

export interface PurchaseResponse {
  status: PurchaseResult;
  userId: string;
}

export interface SecuredResponse {
  userId: string;
  secured: boolean;
}

export async function fetchStatus(): Promise<SaleStatus> {
  const res = await fetch('/api/sale/status');
  if (!res.ok) throw new Error('status unavailable');
  return res.json();
}

export async function attemptPurchase(userId: string): Promise<PurchaseResponse> {
  const res = await fetch('/api/sale/purchase', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  // The API encodes the outcome in the JSON body even for 4xx/409, so parse
  // regardless of status code.
  return res.json();
}

export async function checkSecured(userId: string): Promise<SecuredResponse> {
  const res = await fetch(`/api/sale/secured?userId=${encodeURIComponent(userId)}`);
  if (!res.ok) throw new Error('secured check failed');
  return res.json();
}
