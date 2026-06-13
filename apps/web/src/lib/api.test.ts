import { afterEach, describe, expect, it, vi } from 'vitest';
import { attemptPurchase, createSession, fetchSecured, fetchStatus, logout } from '@/lib/api';

// The api layer is built on openapi-fetch, which drives the real global fetch
// and parses real Response bodies (text() then JSON.parse). So the mocks return
// genuine Response objects rather than the hand-rolled stubs the old hand-rolled
// fetch layer could get away with.
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
/** A non-JSON (HTML) body, as nginx returns for its own edge-level 429/502/503. */
function htmlResponse(status: number): Response {
  return new Response('<html><body>nginx</body></html>', {
    status,
    headers: { 'content-type': 'text/html' },
  });
}

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

afterEach(() => {
  fetchMock.mockReset();
});

describe('attemptPurchase', () => {
  it('returns the body status even on a 4xx (outcome rides in the JSON)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(409, { status: 'SOLD_OUT', userId: 'a' }));
    expect(await attemptPurchase()).toBe('SOLD_OUT');
  });

  it("maps an edge-level HTML 429 (nginx limit_req) to RATE_LIMITED, not 'service broken'", async () => {
    fetchMock.mockResolvedValue(htmlResponse(429));
    expect(await attemptPurchase()).toBe('RATE_LIMITED');
  });

  it('maps a body-less 401 to UNAUTHENTICATED via the status-code fallback', async () => {
    fetchMock.mockResolvedValue(htmlResponse(401));
    expect(await attemptPurchase()).toBe('UNAUTHENTICATED');
  });

  it('treats an unknown status string as SERVICE_UNAVAILABLE rather than trusting it', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { status: 'TOTALLY_NEW_CODE' }));
    expect(await attemptPurchase()).toBe('SERVICE_UNAVAILABLE');
  });
});

describe('fetchStatus', () => {
  it('returns the parsed status payload', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { saleId: 'ss', remaining: 3 }));
    expect(await fetchStatus()).toMatchObject({ saleId: 'ss', remaining: 3 });
  });

  it('throws on a non-2xx so the poller can surface the offline banner', async () => {
    fetchMock.mockResolvedValue(htmlResponse(503));
    await expect(fetchStatus()).rejects.toThrow();
  });
});

describe('fetchSecured', () => {
  it('resolves null on 401 (no session) so the caller falls back to sign-in', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { status: 'UNAUTHENTICATED' }));
    expect(await fetchSecured()).toBeNull();
  });

  it('throws on a server error (distinct from "no session")', async () => {
    fetchMock.mockResolvedValue(htmlResponse(503));
    await expect(fetchSecured()).rejects.toThrow();
  });

  it('returns the secured payload for a valid session', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { userId: 'a', secured: true }));
    expect(await fetchSecured()).toEqual({ userId: 'a', secured: true });
  });
});

describe('createSession', () => {
  it('returns the server-canonicalized userId on success', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { userId: 'alice@example.com' }));
    expect(await createSession('  Alice@Example.COM ')).toBe('alice@example.com');
  });

  it('throws when the session request is rejected (e.g. rate-limited)', async () => {
    fetchMock.mockResolvedValue(htmlResponse(429));
    await expect(createSession('a')).rejects.toThrow();
  });
});

describe('logout', () => {
  it('is best-effort: a network failure does not reject', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    await expect(logout()).resolves.toBeUndefined();
  });
});
