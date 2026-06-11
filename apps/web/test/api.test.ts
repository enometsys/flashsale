import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attemptPurchase,
  fetchSecured,
  fetchStatus,
  logout,
  requestCode,
  verifyCode,
} from '../src/api.js';

/** Minimal Response stand-ins: a JSON body, or a body that fails to parse (HTML). */
function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}
function htmlResponse(status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.reject(new SyntaxError('Unexpected token <')),
  } as Response;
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
  it('resolves null on 401 (no session) so the caller falls back to verification', async () => {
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

describe('requestCode / verifyCode', () => {
  it('returns the revealed code in demo mode and tolerates its absence', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { identifier: 'a', code: '123456' }));
    expect(await requestCode('a')).toEqual({ code: '123456' });

    fetchMock.mockResolvedValue(jsonResponse(200, { identifier: 'a' }));
    expect(await requestCode('a')).toEqual({ code: undefined });
  });

  it('throws when the code request is rejected (e.g. rate-limited)', async () => {
    fetchMock.mockResolvedValue(htmlResponse(429));
    await expect(requestCode('a')).rejects.toThrow();
  });

  it('verifyCode resolves true on 200 and false on 401 (wrong code)', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { userId: 'a' }));
    expect(await verifyCode('a', '123456')).toBe(true);
    fetchMock.mockResolvedValue(jsonResponse(401, { status: 'UNAUTHENTICATED' }));
    expect(await verifyCode('a', '000000')).toBe(false);
  });
});

describe('logout', () => {
  it('is best-effort: a network failure does not reject', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    await expect(logout()).resolves.toBeUndefined();
  });
});
