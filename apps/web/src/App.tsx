import { useEffect, useMemo, useState } from 'react';
import { useSaleStatus } from './hooks/useSaleStatus.js';
import { attemptPurchase, checkSecured, type PurchaseResult } from './api.js';

const FEEDBACK: Record<PurchaseResult, { tone: 'good' | 'bad' | 'warn'; text: string }> = {
  PURCHASED: { tone: 'good', text: '🎉 Success! You secured the item.' },
  ALREADY_PURCHASED: { tone: 'good', text: '✅ You already secured this item.' },
  SOLD_OUT: { tone: 'bad', text: '😔 Sold out — all stock has been claimed.' },
  SALE_ENDED: { tone: 'bad', text: 'The sale has ended.' },
  SALE_NOT_STARTED: { tone: 'warn', text: 'The sale has not started yet.' },
  INVALID_REQUEST: { tone: 'bad', text: 'Please enter a valid user identifier.' },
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

export function App(): JSX.Element {
  const { status, error, skewMs } = useSaleStatus();
  const [userId, setUserId] = useState(() => localStorage.getItem('userId') ?? '');
  const [result, setResult] = useState<PurchaseResult | null>(null);
  const [secured, setSecured] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    localStorage.setItem('userId', userId);
  }, [userId]);

  // Reflect prior purchases when the user identifier changes.
  useEffect(() => {
    setResult(null);
    if (!userId) {
      setSecured(false);
      return;
    }
    let active = true;
    checkSecured(userId)
      .then((r) => active && setSecured(r.secured))
      .catch(() => active && setSecured(false));
    return () => {
      active = false;
    };
  }, [userId]);

  const countdownTarget = status?.status === 'upcoming' ? status.startTime : status?.endTime;
  const countdownLabel = status?.status === 'upcoming' ? 'Starts in' : 'Ends in';
  const countdown = useCountdown(countdownTarget, skewMs);

  const canBuy = useMemo(
    () => status?.status === 'active' && userId.trim().length > 0 && !busy && !secured,
    [status, userId, busy, secured],
  );

  const onBuy = async (): Promise<void> => {
    if (!userId.trim()) {
      setResult('INVALID_REQUEST');
      return;
    }
    setBusy(true);
    try {
      const res = await attemptPurchase(userId.trim());
      setResult(res.status);
      if (res.status === 'PURCHASED' || res.status === 'ALREADY_PURCHASED') {
        setSecured(true);
      }
    } catch {
      setResult('SERVICE_UNAVAILABLE');
    } finally {
      setBusy(false);
    }
  };

  const feedback = result ? FEEDBACK[result] : null;
  const soldPct = status ? ((status.totalStock - status.remaining) / status.totalStock) * 100 : 0;

  return (
    <main className="card">
      <header>
        <span className={`badge badge-${status?.status ?? 'loading'}`}>
          {status?.status ?? (error ? 'offline' : 'loading')}
        </span>
        <h1>Limited Edition Drop</h1>
        <p className="muted">Product {status?.productId ?? '—'} · one per customer</p>
      </header>

      {status && (
        <section className="stats">
          <div className="countdown">
            <span className="muted">{countdownLabel}</span>
            <strong>{countdown || '—'}</strong>
          </div>
          <div className="stock">
            <div className="stock-row">
              <span>{status.remaining} left</span>
              <span className="muted">of {status.totalStock}</span>
            </div>
            <div className="bar">
              <div className="bar-fill" style={{ width: `${Math.min(100, soldPct)}%` }} />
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
          autoComplete="off"
          onChange={(e) => setUserId(e.target.value)}
        />
        <button className="buy-btn" disabled={!canBuy} onClick={() => void onBuy()}>
          {secured ? 'Secured ✓' : busy ? 'Processing…' : 'Buy Now'}
        </button>
      </section>

      {feedback && <div className={`feedback feedback-${feedback.tone}`}>{feedback.text}</div>}
      {error && !feedback && <div className="feedback feedback-bad">Cannot reach the server.</div>}
    </main>
  );
}
