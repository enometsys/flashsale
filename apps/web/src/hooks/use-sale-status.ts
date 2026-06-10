import { useEffect, useState } from 'react';
import { fetchStatus, type SaleStatus } from '../api.js';

interface UseSaleStatus {
  status: SaleStatus | null;
  error: boolean;
  /** Clock skew (serverTime - localTime) in ms, for a trustworthy countdown. */
  skewMs: number;
}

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
        const s = await fetchStatus(controller.signal);
        if (!active) return;
        lifecycle = s.status;
        setSkewMs(Date.parse(s.serverTime) - Date.now());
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
