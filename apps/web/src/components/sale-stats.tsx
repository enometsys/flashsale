import { Skeleton } from '@/components/ui/skeleton';
import { useCountdown } from '@/hooks/use-countdown';
import type { SaleStatus } from '@/lib/api';

interface SaleStatsProps {
  status: SaleStatus | null;
  error: boolean;
  skewMs: number;
}

export function SaleStats({ status, error, skewMs }: SaleStatsProps) {
  const countdownTarget =
    status?.status === 'upcoming'
      ? status.startTime
      : status?.status === 'active'
        ? status.endTime
        : undefined;
  const countdownLabel = status?.status === 'upcoming' ? 'Starts in' : 'Ends in';
  // Hook must run unconditionally — call it before any early return.
  const countdown = useCountdown(countdownTarget, skewMs);

  if (!status && !error) {
    return (
      <section className="my-6 flex gap-4" aria-busy="true">
        <Skeleton className="h-11 flex-1 rounded-xl" aria-label="Loading sale status" />
      </section>
    );
  }

  if (!status) return null;

  const remainingPct =
    status.totalStock > 0
      ? Math.min(100, Math.max(0, (status.remaining / status.totalStock) * 100))
      : 0;

  return (
    <section className="my-6 flex gap-4">
      {countdownTarget && (
        <div className="flex flex-col gap-0.5">
          <span className="text-sm text-muted-foreground">{countdownLabel}</span>
          <strong className="text-2xl tabular-nums">{countdown || '—'}</strong>
        </div>
      )}
      <div className="flex flex-1 flex-col justify-center gap-1.5">
        <div className="flex justify-between font-semibold">
          <span>{status.remaining} left</span>
          <span className="text-sm text-muted-foreground">of {status.totalStock}</span>
        </div>
        {/* Fill represents stock still available, so it shrinks toward 0 as it sells out. */}
        <div className="h-2 overflow-hidden rounded-full bg-border">
          <div
            className="h-full bg-linear-to-r from-good to-primary transition-[width] duration-400 ease-out"
            style={{ width: `${remainingPct}%` }}
          />
        </div>
      </div>
    </section>
  );
}
