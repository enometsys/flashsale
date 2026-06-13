import { describe, expect, it } from 'vitest';
import { parseFields, toOrder, isPermanentDbError } from './index.js';

describe('parseFields / toOrder', () => {
  it('parses flat field arrays into objects', () => {
    expect(parseFields(['user', 'alice', 'rid', 'r1'])).toEqual({ user: 'alice', rid: 'r1' });
  });

  it('maps a well-formed entry to an order', () => {
    const order = toOrder(
      ['user', 'alice', 'rid', 'r1', 'ts', '1700000000000', 'product', 'p1'],
      'sale-x',
    );
    expect(order).toMatchObject({
      userId: 'alice',
      reservationId: 'r1',
      productId: 'p1',
      saleId: 'sale-x',
      reservedAtMs: 1_700_000_000_000,
    });
  });

  it('returns null for a malformed entry (missing rid)', () => {
    expect(toOrder(['user', 'alice'], 'sale-x')).toBeNull();
  });
});

describe('isPermanentDbError', () => {
  it('condemns data/integrity/SQL SQLSTATE classes', () => {
    expect(isPermanentDbError({ code: '23502' })).toBe(true); // not_null_violation
    expect(isPermanentDbError({ code: '22P02' })).toBe(true); // invalid_text_representation
    expect(isPermanentDbError({ code: '42601' })).toBe(true); // syntax_error
  });

  it('treats connection/resource trouble as transient', () => {
    expect(isPermanentDbError({ code: 'ECONNREFUSED' })).toBe(false); // socket-level
    expect(isPermanentDbError({ code: '08006' })).toBe(false); // connection_failure
    expect(isPermanentDbError({ code: '57P01' })).toBe(false); // admin_shutdown
    expect(isPermanentDbError(new Error('boom'))).toBe(false); // no code at all
  });
});
