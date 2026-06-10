import { useEffect, useState } from 'react';
import { useSaleStatus } from './hooks/useSaleStatus.js';
import {
  attemptPurchase,
  checkSecured,
  createSession,
  type PurchaseResult,
} from './api.js';

const FEEDBACK: Record<PurchaseResult, { tone: 'good' | 'bad' | 'warn'; text: string }> = {
  PURCHASED: { tone: 'good', text: '🎉 Success! You secured the item.' },
  ALREADY_PURCHASED: { tone: 'good', text: '✅ You already secured this item.' },
  SOLD_OUT: { tone: 'bad', text: '😔 Sold out — all stock has been claimed.' },
  SALE_ENDED: { tone: 'bad', text: 'The sale has ended.' },
  SALE_NOT_STARTED: { tone: 'warn', text: 'The sale has not started yet.' },
  INVALID_REQUEST: { tone: 'bad', text: 'Please enter a valid user identifier.' },
  UNAUTHENTICATED: { tone: 'bad', text: 'Your session expired — please re-enter your identifier.' },
  RATE_LIMITED: { tone: 'warn', text: 'Too many attempts — please slow down and try again.' },
  SERVICE_UNAVAILABLE: { tone: 'bad', text: 'Service is busy — please try again.' },
};

function useCountdown(targetIso: string | undefined, skewMs: number): string {
  const [, force] = useState(0);
  useEffect(() => {
    const id = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  if (!targetIso) return '';
  const remaining = Date.parse(targetIso) - (Date.now() + skewMs);
  if (remaining <= 0) return '00:00:00';
  const s = Math.floor(remaining / 1000);
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function App() {
  const { status, error, skewMs } = useSaleStatus();
  const [userId, setUserId] = useState(() => localStorage.getItem('userId') ?? '');
  const [result, setResult] = useState<PurchaseResult | null>(null);
  const [secured, setSecured] = useState(false);
  const [busy, setBusy] = useState(false);

  // Reflect prior purchases when the user identifier changes: (re)establish the
  // session for that identity, then ask the server whether it already won.
  useEffect(() => {
    setResult(null);
    const trimmed = userId.trim();
    if (!trimmed) {
      setSecured(false);
      return;
    }
    localStorage.setItem('userId', trimmed);
    const controller = new AbortController();
    void (async () => {
      try {
        await createSession(trimmed, controller.signal);
        setSecured(await checkSecured(controller.signal));
      } catch {
        if (!controller.signal.aborted) setSecured(false);
      }
    })();
    return () => controller.abort();
  }, [userId]);

  // Countdown only applies to upcoming (→start) and active (→end) sales.
  const countdownTarget =
    status?.status === 'upcoming'
      ? status.startTime
      : status?.status === 'active'
        ? status.endTime
        : undefined;
  const countdownLabel = status?.status === 'upcoming' ? 'Starts in' : 'Ends in';
  const countdown = useCountdown(countdownTarget, skewMs);

  const canBuy =
    status?.status === 'active' && userId.trim().length > 0 && !busy && !secured;

  const onBuy = async (): Promise<void> => {
    const trimmed = userId.trim();
    if (!trimmed) {
      setResult('INVALID_REQUEST');
      return;
    }
    setBusy(true);
    try {
      await createSession(trimmed);
      const outcome = await attemptPurchase();
      setResult(outcome);
      if (outcome === 'PURCHASED' || outcome === 'ALREADY_PURCHASED') {
        setSecured(true);
      }
    } catch {
      setResult('SERVICE_UNAVAILABLE');
    } finally {
      setBusy(false);
    }
  };

  const feedback = result ? FEEDBACK[result] : null;
  const remainingPct = status ? (status.remaining / status.totalStock) * 100 : 0;

  return (
    <main className="card">
      <header>
        <span className={`badge badge-${status?.status ?? 'loading'}`}>
          {status?.status ?? (error ? 'offline' : 'loading')}
        </span>
        <h1>Limited Edition Drop</h1>
        <p className="muted">Product {status?.productId ?? '—'} · one per customer</p>
      </header>

      {!status && !error && (
        <section className="stats" aria-busy="true">
          <div className="skeleton" aria-label="Loading sale status" />
        </section>
      )}

      {status && (
        <section className="stats">
          {countdownTarget && (
            <div className="countdown">
              <span className="muted">{countdownLabel}</span>
              <strong>{countdown || '—'}</strong>
            </div>
          )}
          <div className="stock">
            <div className="stock-row">
              <span>{status.remaining} left</span>
              <span className="muted">of {status.totalStock}</span>
            </div>
            <div className="bar">
              <div className="bar-fill" style={{ width: `${Math.max(0, remainingPct)}%` }} />
            </div>
          </div>
        </section>
      )}

      <section className="buy">
        <label htmlFor="userId">Your identifier (username or email)</label>
        <input
          id="userId"
          type="text"
          value={userId}
          placeholder="alice@example.com"
          autoComplete="username"
          aria-describedby="purchase-feedback"
          onChange={(e) => setUserId(e.target.value)}
        />
        <button className="buy-btn" disabled={!canBuy} onClick={() => void onBuy()}>
          {secured ? 'Secured ✓' : busy ? 'Processing…' : 'Buy Now'}
        </button>
      </section>

      <div id="purchase-feedback" role="status" aria-live="polite" aria-atomic="true">
        {feedback && <div className={`feedback feedback-${feedback.tone}`}>{feedback.text}</div>}
        {error && !feedback && <div className="feedback feedback-bad">Cannot reach the server.</div>}
      </div>
    </main>
  );
}
