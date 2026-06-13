import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

vi.mock('@/hooks/use-sale-status', () => ({ useSaleStatus: vi.fn() }));
vi.mock('@/lib/api', () => ({
  createSession: vi.fn(),
  fetchSecured: vi.fn(),
  attemptPurchase: vi.fn(),
  logout: vi.fn(),
}));

import { App } from './App.js';
import { useSaleStatus } from '@/hooks/use-sale-status';
import { attemptPurchase, createSession, fetchSecured, logout } from '@/lib/api';
import type { ApiStatus } from '@/lib/api';
import { status } from '../test/helpers.js';

// usePurchaseFlow drives the buy attempt through react-query's useMutation, so
// every render needs a provider. A fresh client per test keeps mutation state
// (and retries-off) isolated between cases.
function renderApp() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<App />, { wrapper });
}

/** Drive the sign-in flow to the "ready" state for `name`. */
async function signInAs(name: string): Promise<void> {
  await userEvent.type(screen.getByLabelText(/identifier/i), name);
  await userEvent.click(screen.getByRole('button', { name: /continue/i }));
  await screen.findByRole('button', { name: /buy now|secured/i });
}

beforeEach(() => {
  vi.clearAllMocks();
  (createSession as Mock).mockImplementation((id: string) =>
    Promise.resolve(id.trim().toLowerCase()),
  );
  // Default: no existing session on mount.
  (fetchSecured as Mock).mockResolvedValue(null);
});

describe('App', () => {
  it('starts on the identify step with no Buy Now button', () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    renderApp();
    expect(screen.getByRole('button', { name: /continue/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /buy now/i })).not.toBeInTheDocument();
  });

  it('enables Buy Now once signed in and the sale is active', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    renderApp();
    await signInAs('alice');
    expect(screen.getByRole('button', { name: /buy now/i })).toBeEnabled();
  });

  it('keeps Buy Now disabled while the sale is upcoming', async () => {
    (useSaleStatus as Mock).mockReturnValue({
      status: status({ status: 'upcoming' }),
      error: false,
      skewMs: 0,
    });
    renderApp();
    await signInAs('alice');
    expect(screen.getByRole('button', { name: /buy now/i })).toBeDisabled();
  });

  it('stays on the identify step when the session request fails', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (createSession as Mock).mockRejectedValue(new Error('400'));
    renderApp();
    await userEvent.type(screen.getByLabelText(/identifier/i), 'alice');
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByText(/could not sign in/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /buy now/i })).not.toBeInTheDocument();
  });

  it('shows the server-canonicalized identifier once signed in', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    renderApp();
    await signInAs('Alice@Example.COM');
    expect(screen.getByText('alice@example.com')).toBeInTheDocument();
  });

  it('signs in then purchases, showing success feedback', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (attemptPurchase as Mock).mockResolvedValue('PURCHASED');
    renderApp();
    await signInAs('alice');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));

    await waitFor(() => expect(attemptPurchase).toHaveBeenCalled());
    expect(await screen.findByText(/secured the item/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /secured/i })).toBeInTheDocument();
  });

  it('surfaces a sold-out outcome', async () => {
    (useSaleStatus as Mock).mockReturnValue({
      status: status({ remaining: 0 }),
      error: false,
      skewMs: 0,
    });
    (attemptPurchase as Mock).mockResolvedValue('SOLD_OUT');
    renderApp();
    await signInAs('bob');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));
    expect(await screen.findByText(/sold out/i)).toBeInTheDocument();
  });

  it('resumes a still-valid session on mount, skipping sign-in', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (fetchSecured as Mock).mockResolvedValue({ userId: 'carol', secured: true });
    renderApp();
    expect(await screen.findByRole('button', { name: /secured/i })).toBeInTheDocument();
    expect(createSession).not.toHaveBeenCalled();
  });

  it('shows an offline banner when the status feed errors', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: null, error: true, skewMs: 0 });
    renderApp();
    expect(await screen.findByText(/cannot reach the server/i)).toBeInTheDocument();
  });

  it('announces feedback via an aria-live status region', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (attemptPurchase as Mock).mockResolvedValue('PURCHASED');
    renderApp();
    await signInAs('alice');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));
    const live = await screen.findByText(/secured the item/i);
    expect(live.closest('[aria-live]')).toHaveAttribute('aria-live', 'polite');
  });

  // Every ApiStatus outcome maps to user-readable feedback. The Record type
  // makes a MISSING entry a compile error; this pins the runtime wiring.
  it.each<[ApiStatus, RegExp | string]>([
    ['PURCHASED', /secured the item/i],
    ['ALREADY_PURCHASED', /already secured this item/i],
    ['SOLD_OUT', /sold out/i],
    ['SALE_ENDED', /sale has ended/i],
    ['SALE_NOT_STARTED', /not started yet/i],
    ['INVALID_REQUEST', /valid user identifier/i],
    ['UNAUTHENTICATED', /session expired/i],
    ['RATE_LIMITED', /slow down/i],
    ['BUSY', /try again in a moment/i],
    ['SERVICE_UNAVAILABLE', 'Service is busy — please try again.'],
  ])('shows feedback for a %s outcome', async (outcome, text) => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (attemptPurchase as Mock).mockResolvedValue(outcome);
    renderApp();
    await signInAs('alice');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('shows service-unavailable feedback when the purchase call itself rejects', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (attemptPurchase as Mock).mockRejectedValue(new Error('network down'));
    renderApp();
    await signInAs('alice');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));
    expect(await screen.findByText('Service is busy — please try again.')).toBeInTheDocument();
  });

  it('submits the identifier form via Enter (form semantics)', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    renderApp();
    await userEvent.type(screen.getByLabelText(/identifier/i), 'alice{Enter}');
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('button', { name: /buy now/i })).toBeInTheDocument();
  });

  it('ignores Enter-mashing while a request is in flight (busy guard)', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    // A request that never resolves keeps the form busy.
    (createSession as Mock).mockImplementation(() => new Promise(() => {}));
    renderApp();
    const input = screen.getByLabelText(/identifier/i);
    await userEvent.type(input, 'alice{Enter}');
    await userEvent.type(input, '{Enter}{Enter}');
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('advances to ready when sign-in succeeds but the secured check fails', async () => {
    // The cookie IS set at this point; a transient fetchSecured failure must
    // not dead-end the user — the server corrects any stale secured state on
    // Buy Now (ALREADY_PURCHASED).
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (fetchSecured as Mock)
      .mockResolvedValueOnce(null) // mount-time resume: no session
      .mockRejectedValueOnce(new Error('blip')); // post-sign-in check fails
    renderApp();
    await userEvent.type(screen.getByLabelText(/identifier/i), 'alice');
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByRole('button', { name: /buy now/i })).toBeEnabled();
    expect(screen.queryByText(/could not sign in/i)).not.toBeInTheDocument();
  });

  it('clears the session cookie when switching identifiers', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    renderApp();
    await signInAs('alice');
    await userEvent.click(screen.getByRole('button', { name: /\(change\)/i }));
    expect(logout).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /continue/i })).toBeInTheDocument();
  });

  it('a late session-resume cannot clobber a flow the user already started', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    // Mount-time resume resolves SLOWLY with an old identity...
    let resolveResume!: (v: unknown) => void;
    (fetchSecured as Mock).mockImplementationOnce(
      () => new Promise((resolve) => (resolveResume = resolve)),
    );
    // ...while the user's own sign-in is still in flight.
    (createSession as Mock).mockImplementation(() => new Promise(() => {}));
    renderApp();
    await userEvent.type(screen.getByLabelText(/identifier/i), 'new-me');
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    // The stale resume finally lands — it must NOT yank the user to 'ready'.
    resolveResume({ userId: 'old-me', secured: true });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /signing in/i })).toBeInTheDocument(),
    );
    expect(screen.queryByText(/old-me/)).not.toBeInTheDocument();
  });
});
