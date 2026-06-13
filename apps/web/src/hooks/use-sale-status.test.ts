import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';

vi.mock('@/lib/api', () => ({ fetchStatus: vi.fn() }));

import { fetchStatus } from '@/lib/api';
import type { SaleStatus } from '@/lib/api';
import { useSaleStatus } from './use-sale-status.js';
import { status } from '../../test/helpers.js';

// A fresh client per test isolates the query cache (and turns retries off, so a
// rejected fetch surfaces as an error immediately instead of being retried).
function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useSaleStatus', () => {
  it('schedules the next poll only after the previous completes — polls never overlap', async () => {
    let resolveFirst!: (v: SaleStatus) => void;
    (fetchStatus as Mock)
      .mockImplementationOnce(() => new Promise<SaleStatus>((r) => (resolveFirst = r)))
      .mockResolvedValue(status());

    const { unmount } = renderHook(() => useSaleStatus(2000), { wrapper: makeWrapper() });
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    // Plenty of poll intervals elapse while the first request is still in
    // flight — a setInterval implementation would have fired again. react-query
    // only arms the next refetch once the current one settles.
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst(status());
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(fetchStatus).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('aborts the in-flight request on unmount', async () => {
    let captured: AbortSignal | undefined;
    (fetchStatus as Mock).mockImplementation((signal: AbortSignal) => {
      captured = signal;
      return new Promise(() => {}); // never resolves
    });
    const { unmount } = renderHook(() => useSaleStatus(), { wrapper: makeWrapper() });
    // Let the query start so the queryFn (and its signal) is created.
    await act(() => vi.advanceTimersByTimeAsync(0));
    unmount();
    expect(captured?.aborted).toBe(true);
  });

  it('slows the poll to 30s once the sale has ended', async () => {
    (fetchStatus as Mock).mockResolvedValue(status({ status: 'ended' }));
    const { unmount } = renderHook(() => useSaleStatus(2000), { wrapper: makeWrapper() });
    await act(() => vi.advanceTimersByTimeAsync(0)); // flush the first tick
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    // The normal cadence would have polled here.
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(28_000));
    expect(fetchStatus).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('ignores sub-threshold skew jitter but adopts genuine skew', async () => {
    // Fake timers freeze Date.now(), so serverTime offsets ARE the samples.
    (fetchStatus as Mock)
      .mockResolvedValueOnce(status({ serverTime: new Date(Date.now() + 100).toISOString() }))
      .mockResolvedValueOnce(status({ serverTime: new Date(Date.now() + 5_000).toISOString() }));

    const { result, unmount } = renderHook(() => useSaleStatus(2000), { wrapper: makeWrapper() });
    // Flush the first poll one tick past t=0. react-query arms the next refetch
    // `pollMs` after this one settles, so settling at t=1 puts poll #2 at t=2001;
    // the 2000ms advance below then lands a hair past that boundary, which lets
    // poll #2's resolution fully commit (a flush landing exactly on the boundary
    // fires the timer but defers its microtask continuation to the next pass).
    await act(() => vi.advanceTimersByTimeAsync(1));
    // +100ms is within the jitter band — not adopted (the countdown effect
    // would otherwise re-arm every poll).
    expect(result.current.skewMs).toBe(0);

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    // +5s of serverTime offset sampled ~2s later = ~3s of skew (rtt ≈ 0 under
    // fake timers) — genuine, so adopted.
    expect(result.current.skewMs).toBe(3_000);
    unmount();
  });

  it('flags an error (and keeps polling) when the fetch fails', async () => {
    (fetchStatus as Mock).mockRejectedValueOnce(new Error('down')).mockResolvedValue(status());

    const { result, unmount } = renderHook(() => useSaleStatus(2000), { wrapper: makeWrapper() });
    // Settle the first (failing) poll at t=1 so poll #2 fires at t=2001; the
    // 2000ms advance below crosses that boundary and lets the recovery commit.
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.error).toBe(true);

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(result.current.error).toBe(false);
    expect(result.current.status).not.toBeNull();
    unmount();
  });
});
