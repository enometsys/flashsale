import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { SaleStats } from './sale-stats.js';
import { status } from '../../test/helpers.js';

/** The gradient fill div whose inline width reflects remaining stock. */
function fillWidth(container: HTMLElement): string {
  const fill = container.querySelector<HTMLElement>('[class*="bg-linear-to-r"]');
  expect(fill).not.toBeNull();
  return fill!.style.width;
}

describe('SaleStats stock bar', () => {
  it('fills 50% when 5 of 10 remain', () => {
    const { container } = render(
      <SaleStats status={status({ remaining: 5, totalStock: 10 })} error={false} skewMs={0} />,
    );
    expect(fillWidth(container)).toBe('50%');
  });

  it('falls back to 0% when totalStock is 0 (no divide-by-zero)', () => {
    const { container } = render(
      <SaleStats status={status({ remaining: 0, totalStock: 0 })} error={false} skewMs={0} />,
    );
    expect(fillWidth(container)).toBe('0%');
  });

  it('clamps over-stock to 100%', () => {
    const { container } = render(
      <SaleStats status={status({ remaining: 15, totalStock: 10 })} error={false} skewMs={0} />,
    );
    expect(fillWidth(container)).toBe('100%');
  });

  it('clamps negative remaining to 0%', () => {
    const { container } = render(
      <SaleStats status={status({ remaining: -5, totalStock: 10 })} error={false} skewMs={0} />,
    );
    expect(fillWidth(container)).toBe('0%');
  });
});
