import { useEffect, useState } from 'react';
import { formatCountdown } from '@/lib/countdown';

/**
 * Ticking countdown string. The clock is read inside the effect (never during
 * render, which must stay pure), each tick is aligned to the next whole second
 * so the display can't skip or repeat one, and the timer only runs while there
 * is a target to count down to.
 */
export function useCountdown(targetIso: string | undefined, skewMs: number): string {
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
