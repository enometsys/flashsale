import { useEffect, useRef, useState } from 'react';
import { fetchStatus, type SaleStatus } from '../api.js';

interface UseSaleStatus {
  status: SaleStatus | null;
  error: boolean;
  /** Clock skew (serverTime - localTime) in ms, for a trustworthy countdown. */
  skewMs: number;
}

/** Polls the sale status on an interval and tracks server/client clock skew. */
export function useSaleStatus(pollMs = 2000): UseSaleStatus {
  const [status, setStatus] = useState<SaleStatus | null>(null);
  const [error, setError] = useState(false);
  const skewRef = useRef(0);

  useEffect(() => {
    let active = true;

    const tick = async (): Promise<void> => {
      try {
        const s = await fetchStatus();
        if (!active) return;
        skewRef.current = Date.parse(s.serverTime) - Date.now();
        setStatus(s);
        setError(false);
      } catch {
        if (active) setError(true);
      }
    };

    void tick();
    const id = setInterval(tick, pollMs);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [pollMs]);

  return { status, error, skewMs: skewRef.current };
}
