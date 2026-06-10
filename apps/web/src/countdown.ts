/**
 * Format a remaining duration (in ms) as `HH:MM:SS`, clamped at zero. Pure and
 * synchronous so it can be unit-tested without timers. Hours are not capped, so a
 * multi-day countdown still renders (e.g. `49:00:00`).
 */
export function formatCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return '00:00:00';
  const totalSeconds = Math.floor(remainingMs / 1000);
  const hh = String(Math.floor(totalSeconds / 3600)).padStart(2, '0');
  const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  const ss = String(totalSeconds % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
