import { Badge } from '@/components/ui/badge';

const BADGE_VARIANT: Record<string, 'active' | 'upcoming' | 'ended' | 'neutral'> = {
  active: 'active',
  upcoming: 'upcoming',
  ended: 'ended',
  loading: 'neutral',
  offline: 'neutral',
};

interface SaleHeaderProps {
  badge: string;
  productId?: string;
}

export function SaleHeader({ badge, productId }: SaleHeaderProps) {
  return (
    <header>
      <Badge variant={BADGE_VARIANT[badge] ?? 'neutral'}>{badge}</Badge>
      <h1 className="mt-3 mb-1 text-2xl font-bold">Limited Edition Drop</h1>
      <p className="text-sm text-muted-foreground">Product {productId ?? '—'} · one per customer</p>
    </header>
  );
}
