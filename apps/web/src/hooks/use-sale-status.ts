import { useEffect, useState } from 'react';
import { fetchStatus, type SaleStatus } from '../api.js';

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

/**
 * Polls the sale status on an interval and tracks server/client clock skew.
 * Uses recursive scheduling (not setInterval) so a slow response never lets two
 * polls overlap, and aborts the in-flight request on unmount.
 */
export function useSaleStatus(pollMs = 2000): UseSaleStatus {
  const [status, setStatus] = useState<SaleStatus | null>(null);
  const [error, setError] = useState(false);
  const [skewMs, setSkewMs] = useState(0);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();

    const tick = async (): Promise<void> => {
      let lifecycle: string | undefined;
      try {
        const t0 = Date.now();
        const s = await fetchStatus(controller.signal);
        const rtt = Date.now() - t0;
        if (!active) return;
        lifecycle = s.status;
        // NTP-style sampling: the server stamped serverTime mid-flight, so
        // compare it against the request midpoint (t0 + RTT/2) to remove the
        // one-way-latency bias; only adopt a sample that moved meaningfully.
        const sample = Date.parse(s.serverTime) - (t0 + rtt / 2);
        setSkewMs((prev) => (Math.abs(sample - prev) > SKEW_TOLERANCE_MS ? sample : prev));
        setStatus(s);
        setError(false);
      } catch {
        if (active) setError(true);
      } finally {
        // Slow down once the sale is over — nothing more will change.
        const next = lifecycle === 'ended' ? Math.max(pollMs, 30_000) : pollMs;
        if (active) timer = setTimeout(() => void tick(), next);
      }
    };

    void tick();
    return () => {
      active = false;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [pollMs]);

  return { status, error, skewMs };
}
