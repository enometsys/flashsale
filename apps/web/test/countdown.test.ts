import { describe, it, expect } from 'vitest';
import { formatCountdown } from '../src/countdown.js';

describe('formatCountdown', () => {
  it('formats hours, minutes, and seconds with zero padding', () => {
    expect(formatCountdown(3_661_000)).toBe('01:01:01');
    expect(formatCountdown(59_000)).toBe('00:00:59');
    expect(formatCountdown(600_000)).toBe('00:10:00');
  });

  it('does not cap hours for long countdowns', () => {
    expect(formatCountdown(49 * 3_600_000)).toBe('49:00:00');
  });

  it('clamps non-positive durations to 00:00:00', () => {
    expect(formatCountdown(0)).toBe('00:00:00');
    expect(formatCountdown(-5_000)).toBe('00:00:00');
  });

  it('floors sub-second remainders', () => {
    expect(formatCountdown(1_999)).toBe('00:00:01');
  });
});
