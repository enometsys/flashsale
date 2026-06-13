import { useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchStatus, type SaleStatus } from '@/lib/api';

interface UseSaleStatus {
  status: SaleStatus | null;
  error: boolean;
  /** Clock skew (serverTime - localTime) in ms, for a trustworthy countdown. */
  skewMs: number;
}

/**
 * Ignore skew samples within this band of the current value. Each sample
 * carries RTT-jitter noise, and `skewMs` is an effect dependency of the
 * countdown timer — adopting every ms-level wobble would tear down and
 * re-create that timer on every poll.
 */
const SKEW_TOLERANCE_MS = 250;

/** A poll result: the payload plus the freshly measured clock-skew sample. */
interface StatusSample {
  payload: SaleStatus;
  skewSample: number;
}

/**
 * Polls the sale status on an interval and tracks server/client clock skew.
 * react-query gives us non-overlapping fetches (a poll is only scheduled after
 * the previous settles) and abort-on-unmount via the query `signal`. The poll
 * cadence is a dynamic `refetchInterval` derived from the latest payload, so it
 * stretches to 30s once the sale has ended.
 */
export function useSaleStatus(pollMs = 2000): UseSaleStatus {
  // `skewMs` must change only when a sample moves past the tolerance band, so
  // the countdown effect doesn't re-arm on every poll. A ref holds the adopted
  // value across renders; `select` reads it and decides whether to advance it.
  const skewRef = useRef(0);

  const query = useQuery({
    queryKey: ['sale', 'status'],
    queryFn: async ({ signal }): Promise<StatusSample> => {
      const t0 = Date.now();
      const payload = await fetchStatus(signal);
      const rtt = Date.now() - t0;
      // NTP-style sampling: the server stamped serverTime mid-flight, so
      // compare it against the request midpoint (t0 + RTT/2) to remove the
      // one-way-latency bias.
      const skewSample = Date.parse(payload.serverTime) - (t0 + rtt / 2);
      return { payload, skewSample };
    },
    // Derive the next interval from the latest payload: slow to 30s once the
    // sale is over (nothing more will change), otherwise the normal cadence.
    refetchInterval: (q) =>
      q.state.data?.payload.status === 'ended' ? Math.max(pollMs, 30_000) : pollMs,
    // Keep polling in the background; the SPA is the whole tab.
    refetchIntervalInBackground: true,
    // Only adopt a skew sample that moved meaningfully past the jitter band.
    select: (data) => {
      if (Math.abs(data.skewSample - skewRef.current) > SKEW_TOLERANCE_MS) {
        skewRef.current = data.skewSample;
      }
      return { payload: data.payload, skewMs: skewRef.current };
    },
  });

  return {
    status: query.data?.payload ?? null,
    error: query.isError,
    skewMs: query.data?.skewMs ?? 0,
  };
}
