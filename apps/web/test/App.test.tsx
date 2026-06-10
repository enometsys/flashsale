import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../src/hooks/use-sale-status.js', () => ({ useSaleStatus: vi.fn() }));
vi.mock('../src/api.js', () => ({
  requestCode: vi.fn(),
  verifyCode: vi.fn(),
  fetchSecured: vi.fn(),
  attemptPurchase: vi.fn(),
}));

import { App } from '../src/App.js';
import { useSaleStatus } from '../src/hooks/use-sale-status.js';
import { attemptPurchase, requestCode, verifyCode, fetchSecured } from '../src/api.js';
import type { SaleStatus } from '../src/api.js';

function status(over: Partial<SaleStatus> = {}): SaleStatus {
  const now = Date.now();
  return {
    saleId: 'ss',
    productId: 'p1',
    status: 'active',
    startTime: new Date(now - 1000).toISOString(),
    endTime: new Date(now + 3_600_000).toISOString(),
    remaining: 5,
    totalStock: 10,
    serverTime: new Date(now).toISOString(),
    ...over,
  };
}

/** Drive the request→verify flow to the "ready" state for `name`. */
async function verifyAs(name: string): Promise<void> {
  await userEvent.type(screen.getByLabelText(/identifier/i), name);
  await userEvent.click(screen.getByRole('button', { name: /send verification code/i }));
  const verifyBtn = await screen.findByRole('button', { name: /verify & continue/i });
  await userEvent.click(verifyBtn);
  await screen.findByRole('button', { name: /buy now|secured/i });
}

beforeEach(() => {
  vi.clearAllMocks();
  (requestCode as Mock).mockResolvedValue({ code: '123456' });
  (verifyCode as Mock).mockResolvedValue(true);
  // Default: no existing session on mount.
  (fetchSecured as Mock).mockResolvedValue(null);
});

describe('App', () => {
  it('starts on the identify step with no Buy Now button', () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    render(<App />);
    expect(screen.getByRole('button', { name: /send verification code/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /buy now/i })).not.toBeInTheDocument();
  });

  it('reveals the demo code on the verify step (mock delivery)', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    render(<App />);
    await userEvent.type(screen.getByLabelText(/identifier/i), 'alice@example.com');
    await userEvent.click(screen.getByRole('button', { name: /send verification code/i }));
    expect(await screen.findByTestId('dev-code')).toHaveTextContent('123456');
  });

  it('enables Buy Now once verified and the sale is active', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    render(<App />);
    await verifyAs('alice');
    expect(screen.getByRole('button', { name: /buy now/i })).toBeEnabled();
  });

  it('keeps Buy Now disabled while the sale is upcoming', async () => {
    (useSaleStatus as Mock).mockReturnValue({
      status: status({ status: 'upcoming' }),
      error: false,
      skewMs: 0,
    });
    render(<App />);
    await verifyAs('alice');
    expect(screen.getByRole('button', { name: /buy now/i })).toBeDisabled();
  });

  it('does not advance past verification when the code is wrong', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (verifyCode as Mock).mockResolvedValue(false);
    render(<App />);
    await userEvent.type(screen.getByLabelText(/identifier/i), 'alice');
    await userEvent.click(screen.getByRole('button', { name: /send verification code/i }));
    await userEvent.click(await screen.findByRole('button', { name: /verify & continue/i }));
    expect(await screen.findByText(/invalid or expired/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /buy now/i })).not.toBeInTheDocument();
  });

  it('verifies then purchases, showing success feedback', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (attemptPurchase as Mock).mockResolvedValue('PURCHASED');
    render(<App />);
    await verifyAs('alice');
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
    render(<App />);
    await verifyAs('bob');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));
    expect(await screen.findByText(/sold out/i)).toBeInTheDocument();
  });

  it('resumes a still-valid session on mount, skipping verification', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (fetchSecured as Mock).mockResolvedValue({ userId: 'carol', secured: true });
    render(<App />);
    expect(await screen.findByRole('button', { name: /secured/i })).toBeInTheDocument();
    expect(requestCode).not.toHaveBeenCalled();
  });

  it('shows an offline banner when the status feed errors', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: null, error: true, skewMs: 0 });
    render(<App />);
    expect(await screen.findByText(/cannot reach the server/i)).toBeInTheDocument();
  });

  it('announces feedback via an aria-live status region', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (attemptPurchase as Mock).mockResolvedValue('PURCHASED');
    render(<App />);
    await verifyAs('alice');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));
    const live = await screen.findByText(/secured the item/i);
    expect(live.closest('[aria-live]')).toHaveAttribute('aria-live', 'polite');
  });
});
