import { useEffect, useState } from 'react';
import { useSaleStatus } from './hooks/use-sale-status.js';
import { formatCountdown } from './countdown.js';
import {
  attemptPurchase,
  fetchSecured,
  requestCode,
  verifyCode,
  type PurchaseResult,
} from './api.js';

const FEEDBACK: Record<PurchaseResult, { tone: 'good' | 'bad' | 'warn'; text: string }> = {
  PURCHASED: { tone: 'good', text: '🎉 Success! You secured the item.' },
  ALREADY_PURCHASED: { tone: 'good', text: '✅ You already secured this item.' },
  SOLD_OUT: { tone: 'bad', text: '😔 Sold out — all stock has been claimed.' },
  SALE_ENDED: { tone: 'bad', text: 'The sale has ended.' },
  SALE_NOT_STARTED: { tone: 'warn', text: 'The sale has not started yet.' },
  INVALID_REQUEST: { tone: 'bad', text: 'Please enter a valid user identifier.' },
  UNAUTHENTICATED: { tone: 'bad', text: 'Your session expired — please verify again.' },
  RATE_LIMITED: { tone: 'warn', text: 'Too many attempts — please slow down and try again.' },
  BUSY: { tone: 'warn', text: 'Service is busy — please try again in a moment.' },
  SERVICE_UNAVAILABLE: { tone: 'bad', text: 'Service is busy — please try again.' },
};

type Phase = 'identify' | 'verify' | 'ready';

/**
 * Ticking countdown string. The clock is read inside the effect (never during
 * render, which must stay pure), each tick is aligned to the next whole second
 * so the display can't skip or repeat one, and the timer only runs while there
 * is a target to count down to.
 */
function useCountdown(targetIso: string | undefined, skewMs: number): string {
  const [label, setLabel] = useState('');
  useEffect(() => {
    if (!targetIso) return;
    const target = Date.parse(targetIso);
    let timer: ReturnType<typeof setTimeout>;
    const tick = (): void => {
      setLabel(formatCountdown(target - (Date.now() + skewMs)));
      // Re-arm aligned to the next whole second so the display never skips one.
      timer = setTimeout(tick, 1000 - (Date.now() % 1000));
    };
    // First paint on the next macrotask (not synchronously inside the effect).
    timer = setTimeout(tick, 0);
    return () => clearTimeout(timer);
  }, [targetIso, skewMs]);

  return label;
}

export function App() {
  const { status, error, skewMs } = useSaleStatus();
  const [identifier, setIdentifier] = useState(() => localStorage.getItem('identifier') ?? '');
  const [phase, setPhase] = useState<Phase>('identify');
  const [code, setCode] = useState('');
  const [devCode, setDevCode] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [result, setResult] = useState<PurchaseResult | null>(null);
  const [secured, setSecured] = useState(false);
  const [busy, setBusy] = useState(false);

  // On mount, if a prior session cookie is still valid we can skip verification
  // entirely and go straight to the ready state.
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const session = await fetchSecured(controller.signal);
        if (controller.signal.aborted || !session) return;
        setIdentifier(session.userId);
        localStorage.setItem('identifier', session.userId);
        setSecured(session.secured);
        setPhase('ready');
      } catch {
        /* no valid session — stay on the identify step */
      }
    })();
    return () => controller.abort();
  }, []);

  const onRequestCode = async (): Promise<void> => {
    const trimmed = identifier.trim();
    if (!trimmed) {
      setAuthError('Please enter your identifier.');
      return;
    }
    setBusy(true);
    setAuthError(null);
    try {
      const { code: issued } = await requestCode(trimmed);
      localStorage.setItem('identifier', trimmed);
      setDevCode(issued ?? null);
      setCode(issued ?? '');
      setPhase('verify');
    } catch {
      setAuthError('Could not send a code — please try again.');
    } finally {
      setBusy(false);
    }
  };

  const onVerify = async (): Promise<void> => {
    setBusy(true);
    setAuthError(null);
    try {
      const ok = await verifyCode(identifier.trim(), code.trim());
      if (!ok) {
        setAuthError('That code is invalid or expired — request a new one.');
        return;
      }
      const session = await fetchSecured();
      setSecured(session?.secured ?? false);
      setPhase('ready');
    } catch {
      setAuthError('Verification failed — please try again.');
    } finally {
      setBusy(false);
    }
  };

  const onChangeIdentity = (): void => {
    setPhase('identify');
    setCode('');
    setDevCode(null);
    setAuthError(null);
    setResult(null);
    setSecured(false);
  };

  const onBuy = async (): Promise<void> => {
    setBusy(true);
    try {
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

  const countdownTarget =
    status?.status === 'upcoming'
      ? status.startTime
      : status?.status === 'active'
        ? status.endTime
        : undefined;
  const countdownLabel = status?.status === 'upcoming' ? 'Starts in' : 'Ends in';
  const countdown = useCountdown(countdownTarget, skewMs);

  const canBuy = status?.status === 'active' && phase === 'ready' && !busy && !secured;
  const buyHint =
    phase !== 'ready'
      ? 'Verify your identifier to enable purchasing.'
      : secured
        ? 'You have already secured your item.'
        : status?.status === 'upcoming'
          ? 'The sale has not started yet.'
          : status?.status === 'ended'
            ? 'The sale has ended.'
            : null;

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
        {phase === 'identify' && (
          <>
            <label htmlFor="identifier">Your identifier (username or email)</label>
            <input
              id="identifier"
              type="text"
              value={identifier}
              placeholder="alice@example.com"
              autoComplete="username"
              aria-describedby="auth-feedback"
              onChange={(e) => setIdentifier(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void onRequestCode()}
            />
            <button className="buy-btn" disabled={busy} onClick={() => void onRequestCode()}>
              {busy ? 'Sending…' : 'Send verification code'}
            </button>
          </>
        )}

        {phase === 'verify' && (
          <>
            <label htmlFor="code">Enter the 6-digit code sent to {identifier.trim()}</label>
            <input
              id="code"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={6}
              value={code}
              placeholder="123456"
              autoComplete="one-time-code"
              aria-describedby="auth-feedback"
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void onVerify()}
            />
            {devCode && (
              <p className="muted" data-testid="dev-code">
                Demo mode: your code is <strong>{devCode}</strong> (delivered by email in
                production).
              </p>
            )}
            <button
              className="buy-btn"
              disabled={busy || code.trim().length !== 6}
              onClick={() => void onVerify()}
            >
              {busy ? 'Verifying…' : 'Verify & continue'}
            </button>
            <button className="link-btn" type="button" onClick={onChangeIdentity}>
              Use a different identifier
            </button>
          </>
        )}

        {phase === 'ready' && (
          <>
            <p className="muted">
              Signed in as <strong>{identifier.trim()}</strong>{' '}
              <button className="link-btn" type="button" onClick={onChangeIdentity}>
                (change)
              </button>
            </p>
            <button
              className="buy-btn"
              disabled={!canBuy}
              aria-disabled={!canBuy}
              aria-describedby={buyHint ? 'buy-hint' : undefined}
              onClick={() => void onBuy()}
            >
              {secured ? 'Secured ✓' : busy ? 'Processing…' : 'Buy Now'}
            </button>
            {buyHint && (
              <p id="buy-hint" className="muted">
                {buyHint}
              </p>
            )}
          </>
        )}
      </section>

      <div id="auth-feedback" role="status" aria-live="polite" aria-atomic="true">
        {feedback && <div className={`feedback feedback-${feedback.tone}`}>{feedback.text}</div>}
        {authError && !feedback && <div className="feedback feedback-bad">{authError}</div>}
        {error && !feedback && !authError && (
          <div className="feedback feedback-bad">Cannot reach the server.</div>
        )}
      </div>
    </main>
  );
}
