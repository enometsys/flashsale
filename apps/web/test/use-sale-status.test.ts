import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../src/api.js', () => ({ fetchStatus: vi.fn() }));

import { fetchStatus } from '../src/api.js';
import type { SaleStatus } from '../src/api.js';
import { useSaleStatus } from '../src/hooks/use-sale-status.js';

function status(over: Partial<SaleStatus> = {}): SaleStatus {
  const now = Date.now();
  return {
    saleId: 'ss',
    productId: 'p1',
    status: 'active',
    startTime: new Date(now - 1000).toISOString(),
    endTime: new Date(now + 3_600_000).toISOString(),
    remaining: 5,
    totalStock: 10,
    serverTime: new Date(now).toISOString(),
    ...over,
  };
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

    const { unmount } = renderHook(() => useSaleStatus(2000));
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    // Plenty of poll intervals elapse while the first request is still in
    // flight — a setInterval implementation would have fired again.
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst(status());
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(fetchStatus).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('aborts the in-flight request on unmount', () => {
    let captured: AbortSignal | undefined;
    (fetchStatus as Mock).mockImplementation((signal: AbortSignal) => {
      captured = signal;
      return new Promise(() => {}); // never resolves
    });
    const { unmount } = renderHook(() => useSaleStatus());
    unmount();
    expect(captured?.aborted).toBe(true);
  });

  it('slows the poll to 30s once the sale has ended', async () => {
    (fetchStatus as Mock).mockResolvedValue(status({ status: 'ended' }));
    const { unmount } = renderHook(() => useSaleStatus(2000));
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

    const { result, unmount } = renderHook(() => useSaleStatus(2000));
    await act(() => vi.advanceTimersByTimeAsync(0));
    // +100ms is within the jitter band — not adopted (the countdown effect
    // would otherwise re-arm every poll).
    expect(result.current.skewMs).toBe(0);

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    // +5s of serverTime offset sampled 2s later = exactly 3s of skew under
    // frozen fake timers (rtt = 0) — genuine, so adopted.
    expect(result.current.skewMs).toBe(3_000);
    unmount();
  });

  it('flags an error (and keeps polling) when the fetch fails', async () => {
    (fetchStatus as Mock).mockRejectedValueOnce(new Error('down')).mockResolvedValue(status());

    const { result, unmount } = renderHook(() => useSaleStatus(2000));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.error).toBe(true);

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(result.current.error).toBe(false);
    expect(result.current.status).not.toBeNull();
    unmount();
  });
});
