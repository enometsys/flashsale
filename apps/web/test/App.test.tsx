import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../src/hooks/useSaleStatus.js', () => ({ useSaleStatus: vi.fn() }));
vi.mock('../src/api.js', () => ({
  createSession: vi.fn().mockResolvedValue(undefined),
  attemptPurchase: vi.fn(),
  checkSecured: vi.fn().mockResolvedValue(false),
}));

import { App } from '../src/App.js';
import { useSaleStatus } from '../src/hooks/useSaleStatus.js';
import { attemptPurchase, createSession, checkSecured } from '../src/api.js';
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

beforeEach(() => {
  vi.clearAllMocks();
  (createSession as Mock).mockResolvedValue(undefined);
  (checkSecured as Mock).mockResolvedValue(false);
});

describe('App', () => {
  it('disables Buy Now until an identifier is entered, even when active', () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    render(<App />);
    expect(screen.getByRole('button', { name: /buy now/i })).toBeDisabled();
  });

  it('enables Buy Now when the sale is active and an identifier is entered', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    render(<App />);
    await userEvent.type(screen.getByLabelText(/identifier/i), 'alice@example.com');
    expect(screen.getByRole('button', { name: /buy now/i })).toBeEnabled();
  });

  it('keeps Buy Now disabled while the sale is upcoming', async () => {
    (useSaleStatus as Mock).mockReturnValue({
      status: status({ status: 'upcoming' }),
      error: false,
      skewMs: 0,
    });
    render(<App />);
    await userEvent.type(screen.getByLabelText(/identifier/i), 'alice');
    expect(screen.getByRole('button', { name: /buy now/i })).toBeDisabled();
  });

  it('establishes a session then purchases, showing success feedback', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (attemptPurchase as Mock).mockResolvedValue('PURCHASED');
    render(<App />);

    await userEvent.type(screen.getByLabelText(/identifier/i), 'alice');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));

    await waitFor(() => expect(attemptPurchase).toHaveBeenCalled());
    expect(createSession).toHaveBeenCalledWith('alice');
    expect(await screen.findByText(/secured the item/i)).toBeInTheDocument();
    // Button reflects the secured state afterward.
    expect(screen.getByRole('button', { name: /secured/i })).toBeInTheDocument();
  });

  it('surfaces a sold-out outcome', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status({ remaining: 0 }), error: false, skewMs: 0 });
    (attemptPurchase as Mock).mockResolvedValue('SOLD_OUT');
    render(<App />);

    await userEvent.type(screen.getByLabelText(/identifier/i), 'bob');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));

    expect(await screen.findByText(/sold out/i)).toBeInTheDocument();
  });

  it('announces feedback via an aria-live status region', async () => {
    (useSaleStatus as Mock).mockReturnValue({ status: status(), error: false, skewMs: 0 });
    (attemptPurchase as Mock).mockResolvedValue('PURCHASED');
    render(<App />);
    await userEvent.type(screen.getByLabelText(/identifier/i), 'alice');
    await userEvent.click(screen.getByRole('button', { name: /buy now/i }));
    const live = await screen.findByText(/secured the item/i);
    expect(live.closest('[aria-live]')).toHaveAttribute('aria-live', 'polite');
  });
});
