// Client-facing API layer. The contract types come straight from @flashsale/contracts
// so the SPA can never drift from the server: a new ApiStatus, a renamed
// field, etc. surfaces as a compile error here. Only the enum is pulled in at
// runtime (to derive the validation set); everything else is type-only.
import { ApiStatus as ApiStatusEnum } from '@flashsale/contracts';
import type { SaleStatusResponse, SecuredResponse, SaleLifecycle } from '@flashsale/contracts';

export type { SaleLifecycle, SecuredResponse };
/** The status payload, named for the SPA. */
export type SaleStatus = SaleStatusResponse;
/** String-literal union of the SDK's ApiStatus values (stays in sync with it). */
export type ApiStatus = `${ApiStatusEnum}`;

// Runtime allow-list derived from the enum, so a new code can't be forgotten.
const KNOWN_STATUSES = new Set<string>(Object.values(ApiStatusEnum));

export async function fetchStatus(signal?: AbortSignal): Promise<SaleStatus> {
  const res = await fetch('/api/sale/status', { signal });
  if (!res.ok) throw new Error('status unavailable');
  return res.json() as Promise<SaleStatus>;
}

/**
 * Step 1 of identity: ask the server to issue a verification code for an
 * identifier. In dev/demo the server returns the code directly (mock delivery);
 * in production it would be emailed and `code` is absent.
 */
export async function requestCode(
  identifier: string,
  signal?: AbortSignal,
): Promise<{ code?: string }> {
  const res = await fetch('/api/session/request', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier }),
    signal,
  });
  if (!res.ok) throw new Error('could not request a code');
  const data = (await res.json().catch(() => ({}))) as { code?: string };
  return { code: data.code };
}

/**
 * Step 2 of identity: submit the code. On success the server sets the session
 * cookie and we resolve `true`; a wrong/expired code resolves `false`.
 */
export async function verifyCode(
  identifier: string,
  code: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await fetch('/api/session/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier, code }),
    signal,
  });
  return res.ok;
}

/**
 * Read the current session's secured state. Returns `null` when there is no
 * valid session (401), so the caller can fall back to the verification flow.
 */
export async function fetchSecured(signal?: AbortSignal): Promise<SecuredResponse | null> {
  const res = await fetch('/api/sale/secured', { signal });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error('secured check failed');
  return res.json() as Promise<SecuredResponse>;
}

/**
 * Map an HTTP status to an outcome when the body couldn't provide one. The
 * edge (nginx) answers its own 429s with an HTML body, so without this
 * fallback an edge-level throttle would read as "service broken" instead of
 * "slow down".
 */
function statusFromHttp(code: number): ApiStatus {
  if (code === 429) return 'RATE_LIMITED';
  if (code === 401) return 'UNAUTHENTICATED';
  if (code === 400) return 'INVALID_REQUEST';
  return 'SERVICE_UNAVAILABLE';
}

/**
 * Attempt a purchase. Identity comes from the session cookie, never the body.
 * The API encodes the outcome in the JSON body even for 4xx/409, so we parse
 * regardless of status code and validate the result is a known code; when the
 * body is non-JSON or unknown, fall back on the HTTP status code.
 */
export async function attemptPurchase(): Promise<ApiStatus> {
  const res = await fetch('/api/sale/purchase', { method: 'POST' });
  const data = (await res.json().catch(() => null)) as { status?: string } | null;
  if (data && typeof data.status === 'string' && KNOWN_STATUSES.has(data.status)) {
    return data.status as ApiStatus;
  }
  return statusFromHttp(res.status);
}

/**
 * Clear the session cookie. Sessions are stateless JWTs, so this IS the
 * complete logout semantics. Best-effort: a network failure just means the
 * cookie lingers until it expires.
 */
export async function logout(): Promise<void> {
  await fetch('/api/session/logout', { method: 'POST' }).catch(() => {});
}
