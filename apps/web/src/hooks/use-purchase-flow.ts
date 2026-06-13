import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { attemptPurchase, createSession, fetchSecured, logout, type ApiStatus } from '@/lib/api';

type Phase = 'identify' | 'ready';

/**
 * The session/purchase state machine: identify → ready, with mount-time
 * session resume, sign-in, identity switching, and the buy attempt itself.
 */
export function usePurchaseFlow() {
  const [identifier, setIdentifier] = useState(() => localStorage.getItem('identifier') ?? '');
  const [phase, setPhase] = useState<Phase>('identify');
  const [authError, setAuthError] = useState<string | null>(null);
  const [result, setResult] = useState<ApiStatus | null>(null);
  const [secured, setSecured] = useState(false);
  const [busy, setBusy] = useState(false);

  // The mount-time session resume must never clobber a flow the user has since
  // started by hand: a slow resume response otherwise yanks them back to the
  // old cookie identity after they typed a different identifier.
  const userActedRef = useRef(false);
  const resumeController = useRef<AbortController | null>(null);

  // On mount, if a prior session cookie is still valid we can skip sign-in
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

  // The buy attempt as a mutation: react-query owns its in-flight lifecycle, so
  // a second click while one is pending is a no-op (idempotent at the UI), and
  // the outcome/error mapping lives in the callbacks. The server itself is the
  // real idempotency authority (one item per user, ALREADY_PURCHASED).
  const purchase = useMutation({
    mutationFn: attemptPurchase,
    onSuccess: (outcome) => {
      setResult(outcome);
      if (outcome === 'PURCHASED' || outcome === 'ALREADY_PURCHASED') {
        setSecured(true);
      }
    },
    onError: () => {
      setResult('SERVICE_UNAVAILABLE');
    },
  });

  const signIn = async (): Promise<void> => {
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
      // The cookie is set — the session exists, so advance unconditionally.
      // The secured check is best-effort cosmetics: if it fails transiently,
      // the server still corrects us on Buy Now (ALREADY_PURCHASED).
      const userId = await createSession(trimmed);
      setIdentifier(userId);
      localStorage.setItem('identifier', userId);
      setPhase('ready');
      try {
        const session = await fetchSecured();
        setSecured(session?.secured ?? false);
      } catch {
        setSecured(false);
      }
    } catch {
      setAuthError('Could not sign in — please check your identifier and try again.');
    } finally {
      setBusy(false);
    }
  };

  const changeIdentity = (): void => {
    // Clear the cookie too — otherwise a reload silently resumes the
    // abandoned identity via the mount effect.
    void logout();
    userActedRef.current = true;
    setPhase('identify');
    setAuthError(null);
    setResult(null);
    setSecured(false);
  };

  const buy = async (): Promise<void> => {
    if (purchase.isPending) return; // already in flight — don't double-fire
    await purchase.mutateAsync().catch(() => {
      /* outcome handled in the mutation callbacks; swallow so buy() never rejects */
    });
  };

  return {
    phase,
    identifier,
    setIdentifier,
    // `busy` covers sign-in; the purchase has its own pending flag.
    busy: busy || purchase.isPending,
    authError,
    result,
    secured,
    signIn,
    changeIdentity,
    buy,
  };
}
