import { Card } from '@/components/ui/card';
import { SaleHeader } from '@/components/sale-header';
import { SaleStats } from '@/components/sale-stats';
import { IdentifyForm } from '@/components/identify-form';
import { BuyPanel } from '@/components/buy-panel';
import { FeedbackRegion } from '@/components/feedback-region';
import { useSaleStatus } from '@/hooks/use-sale-status';
import { usePurchaseFlow } from '@/hooks/use-purchase-flow';

export function App() {
  const { status, error, skewMs } = useSaleStatus();
  const {
    phase,
    identifier,
    setIdentifier,
    busy,
    authError,
    result,
    secured,
    signIn,
    changeIdentity,
    buy,
  } = usePurchaseFlow();

  const badge = status?.status ?? (error ? 'offline' : 'loading');

  return (
    <main className="w-full max-w-[420px]">
      <Card className="gap-0 rounded-[20px] p-7 shadow-[0_20px_60px_rgba(0,0,0,0.4)]">
        <SaleHeader badge={badge} productId={status?.productId} />

        <SaleStats status={status} error={error} skewMs={skewMs} />

        <section className="mt-2 flex flex-col gap-2">
          {phase === 'identify' ? (
            <IdentifyForm
              identifier={identifier}
              busy={busy}
              onIdentifierChange={setIdentifier}
              onSubmit={() => void signIn()}
            />
          ) : (
            <BuyPanel
              identifier={identifier}
              secured={secured}
              busy={busy}
              saleLifecycle={status?.status}
              onBuy={() => void buy()}
              onChangeIdentity={changeIdentity}
            />
          )}
        </section>

        <FeedbackRegion result={result} authError={authError} offline={error} />
      </Card>
    </main>
  );
}
