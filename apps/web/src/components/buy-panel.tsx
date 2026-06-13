import { Button } from '@/components/ui/button';

interface BuyPanelProps {
  identifier: string;
  secured: boolean;
  busy: boolean;
  saleLifecycle: 'upcoming' | 'active' | 'ended' | undefined;
  onBuy: () => void;
  onChangeIdentity: () => void;
}

export function BuyPanel({
  identifier,
  secured,
  busy,
  saleLifecycle,
  onBuy,
  onChangeIdentity,
}: BuyPanelProps) {
  // The panel only renders in the ready phase, so the phase conjunct is implied.
  const canBuy = saleLifecycle === 'active' && !busy && !secured;
  const buyHint = secured
    ? 'You have already secured your item.'
    : saleLifecycle === 'upcoming'
      ? 'The sale has not started yet.'
      : saleLifecycle === 'ended'
        ? 'The sale has ended.'
        : null;

  return (
    <>
      <p className="text-sm text-muted-foreground">
        Signed in as <strong>{identifier.trim()}</strong>{' '}
        <Button
          variant="link"
          type="button"
          onClick={onChangeIdentity}
          className="h-auto p-0 text-sm underline"
        >
          (change)
        </Button>
      </p>
      <Button
        disabled={!canBuy}
        aria-disabled={!canBuy}
        aria-describedby={buyHint ? 'buy-hint' : undefined}
        onClick={onBuy}
        className="h-12 rounded-xl text-base font-bold"
      >
        {secured ? 'Secured ✓' : busy ? 'Processing…' : 'Buy Now'}
      </Button>
      {buyHint && (
        <p id="buy-hint" className="text-sm text-muted-foreground">
          {buyHint}
        </p>
      )}
    </>
  );
}
