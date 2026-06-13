// Client-facing API layer, built on an openapi-fetch client typed by the
// OpenAPI document the server generates (src/lib/api-types.d.ts). The request
// paths, bodies, and response shapes are derived from `paths`/`operations`, so
// the SPA can never drift from the server: a renamed field or a new endpoint
// shows up as a compile error here rather than a runtime surprise. Only the
// ApiStatus enum is pulled in at runtime (to derive the validation set);
// everything else is type-only.
import createClient from 'openapi-fetch';
import { ApiStatus as ApiStatusEnum } from '@flashsale/shared';
import type { operations, paths } from '@/lib/api-types';

/** Success body of GET /api/sale/status, named for the SPA. */
export type SaleStatus =
  operations['getSaleStatus']['responses'][200]['content']['application/json'];

/** Success body of GET /api/sale/secured. */
export type SecuredState =
  operations['getSecured']['responses'][200]['content']['application/json'];

/** String-literal union of the SDK's ApiStatus values (stays in sync with it). */
export type ApiStatus = `${ApiStatusEnum}`;

// Runtime allow-list derived from the enum, so a new code can't be forgotten.
const KNOWN_STATUSES = new Set<string>(Object.values(ApiStatusEnum));

// One client for the whole SPA. Identity rides in an HTTP-only session cookie,
// so every request must carry credentials. The API is always same-origin: in
// dev Vite proxies /api to the server, in Docker nginx routes it. openapi-fetch
// builds `new Request(baseUrl + path)`, which throws on a relative URL under
// Node's fetch (and in tests), so anchor the baseUrl to the current origin —
// same-origin in every deployment, and jsdom provides one under test.
const client = createClient<paths>({
  baseUrl: window.location.origin,
  credentials: 'include',
  // Resolve `fetch` at call time rather than letting openapi-fetch bind
  // `globalThis.fetch` once at construction. The binding-at-construction default
  // would freeze a reference taken before any test (or a future polyfill) could
  // swap the global, so defer the lookup to each request.
  fetch: (...args) => globalThis.fetch(...args),
});

export async function fetchStatus(signal?: AbortSignal): Promise<SaleStatus> {
  const { data } = await client.GET('/api/sale/status', { signal });
  if (!data) throw new Error('status unavailable');
  return data;
}

/**
 * Bind this browser to an identifier: the server canonicalizes it, signs it
 * into an HTTP-only session cookie, and echoes the canonical `userId` back.
 * Throws on failure (invalid identifier, rate limit, server error).
 */
export async function createSession(identifier: string, signal?: AbortSignal): Promise<string> {
  const { data } = await client.POST('/api/session', {
    body: { identifier },
    signal,
  });
  if (!data) throw new Error('could not start a session');
  return data.userId;
}

/**
 * Read the current session's secured state. Returns `null` when there is no
 * valid session (401), so the caller can fall back to the sign-in step.
 */
export async function fetchSecured(signal?: AbortSignal): Promise<SecuredState | null> {
  const { data, response } = await client.GET('/api/sale/secured', { signal });
  if (response.status === 401) return null;
  if (!data) throw new Error('secured check failed');
  return data;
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
 * The API encodes the outcome in the JSON body even for 4xx/409, so we read it
 * regardless of status code (openapi-fetch parks a 2xx body in `data` and a
 * non-2xx body in `error`) and validate the result is a known code; when the
 * body is non-JSON or unknown, fall back on the HTTP status code.
 */
export async function attemptPurchase(): Promise<ApiStatus> {
  const { data, error, response } = await client.POST('/api/sale/purchase');
  const body = (data ?? error) as { status?: string } | undefined;
  if (body && typeof body.status === 'string' && KNOWN_STATUSES.has(body.status)) {
    return body.status as ApiStatus;
  }
  return statusFromHttp(response.status);
}

/**
 * Clear the session cookie. Sessions are stateless JWTs, so this IS the
 * complete logout semantics. Best-effort: a network failure just means the
 * cookie lingers until it expires.
 */
export async function logout(): Promise<void> {
  await client.POST('/api/session/logout').catch(() => {});
}
