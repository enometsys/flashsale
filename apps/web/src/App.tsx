import { useEffect, useRef, useState } from 'react';
import { useSaleStatus } from './hooks/use-sale-status.js';
import { useCountdown } from './hooks/use-countdown.js';
import {
  attemptPurchase,
  fetchSecured,
  logout,
  requestCode,
  verifyCode,
  type ApiStatus,
} from './api.js';

const FEEDBACK: Record<ApiStatus, { tone: 'good' | 'bad' | 'warn'; text: string }> = {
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

export function App() {
  const { status, error, skewMs } = useSaleStatus();
  const [identifier, setIdentifier] = useState(() => localStorage.getItem('identifier') ?? '');
  const [phase, setPhase] = useState<Phase>('identify');
  const [code, setCode] = useState('');
  const [devCode, setDevCode] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [result, setResult] = useState<ApiStatus | null>(null);
  const [secured, setSecured] = useState(false);
  const [busy, setBusy] = useState(false);

  // The mount-time session resume must never clobber a flow the user has since
  // started by hand: a slow resume response otherwise yanks them back to the
  // old cookie identity after they typed a different identifier.
  const userActedRef = useRef(false);
  const resumeController = useRef<AbortController | null>(null);

  // On mount, if a prior session cookie is still valid we can skip verification
  // entirely and go straight to the ready state.
  useEffect(() => {
    const controller = new AbortController();
    resumeController.current = controller;
    void (async () => {
      try {
        const session = await fetchSecured(controller.signal);
        if (controller.signal.aborted || !session || userActedRef.current) return;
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
    if (busy) return; // Enter-mashing must not fire overlapping requests
    userActedRef.current = true;
    resumeController.current?.abort();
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
    if (busy || code.trim().length !== 6) return; // same guards as the button
    setBusy(true);
    setAuthError(null);
    try {
      const ok = await verifyCode(identifier.trim(), code.trim());
      if (!ok) {
        setAuthError('That code is invalid or expired — request a new one.');
        return;
      }
      // The cookie is set — verification HAS succeeded, so advance
      // unconditionally. The secured check is best-effort cosmetics: if it
      // fails transiently, the server still corrects us on Buy Now
      // (ALREADY_PURCHASED), whereas failing here would show a factually
      // wrong "Verification failed" and invite re-submitting a consumed code.
      setPhase('ready');
      try {
        const session = await fetchSecured();
        setSecured(session?.secured ?? false);
      } catch {
        setSecured(false);
      }
    } catch {
      setAuthError('Verification failed — please try again.');
    } finally {
      setBusy(false);
    }
  };

  const onChangeIdentity = (): void => {
    // Clear the cookie too — otherwise a reload silently resumes the
    // abandoned identity via the mount effect.
    void logout();
    userActedRef.current = true;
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
  const badge = status?.status ?? (error ? 'offline' : 'loading');
  const remainingPct =
    status && status.totalStock > 0
      ? Math.min(100, Math.max(0, (status.remaining / status.totalStock) * 100))
      : 0;

  return (
    <main className="card">
      <header>
        <span className={`badge badge-${badge}`}>{badge}</span>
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
              <div className="bar-fill" style={{ width: `${remainingPct}%` }} />
            </div>
          </div>
        </section>
      )}

      <section className="buy">
        {phase === 'identify' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void onRequestCode();
            }}
          >
            <label htmlFor="identifier">Your identifier (username or email)</label>
            <input
              id="identifier"
              type="text"
              value={identifier}
              placeholder="alice@example.com"
              autoComplete="username"
              aria-describedby="auth-feedback"
              onChange={(e) => setIdentifier(e.target.value)}
            />
            <button className="buy-btn" type="submit" disabled={busy}>
              {busy ? 'Sending…' : 'Send verification code'}
            </button>
          </form>
        )}

        {phase === 'verify' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void onVerify();
            }}
          >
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
            />
            {devCode && (
              <p className="muted" data-testid="dev-code">
                Demo mode: your code is <strong>{devCode}</strong> (delivered by email in
                production).
              </p>
            )}
            <button className="buy-btn" type="submit" disabled={busy || code.trim().length !== 6}>
              {busy ? 'Verifying…' : 'Verify & continue'}
            </button>
            <button className="link-btn" type="button" onClick={onChangeIdentity}>
              Use a different identifier
            </button>
          </form>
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
