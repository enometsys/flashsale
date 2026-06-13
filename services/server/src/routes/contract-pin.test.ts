import { describe, expect, it } from 'vitest';
import type { FromSchema } from 'json-schema-to-ts';
import { ApiStatus, type SaleLifecycle } from '@flashsale/shared';
import { saleStatusResponse } from './sale.js';

// Compile-time contract pin. The route response schemas are the wire source of
// truth (they drive both fast-json-stringify and the generated OpenAPI types the
// SPA consumes); the @flashsale/shared types are what the rest of the server and
// the consumer reason about. If a status string-literal union drifts from the
// shared type, the equality assertions below stop compiling — `npm run typecheck`
// fails before any drift can reach the wire.

/** Fails to compile unless `T` is exactly `true`. */
type Assert<T extends true> = T;
/** Bidirectional `extends` is structural equality for string-literal unions. */
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// The only string-literal union in a route response schema is the sale
// lifecycle (`saleStatusResponse.status`). Derive it from the schema exactly as
// the type provider does, then pin it against the shared `SaleLifecycle`: a new
// lifecycle state added on one side but not the other is a compile error here.
type SchemaLifecycle = FromSchema<typeof saleStatusResponse>['status'];

type _LifecycleInSync = Assert<Equal<SchemaLifecycle, SaleLifecycle>>;

// The shared lifecycle and the purchase-outcome `ApiStatus` are disjoint
// vocabularies that must never collapse into each other — a lifecycle value
// leaking into the outcome enum (or vice versa) would let the SPA mis-handle a
// status. Pin that they share no members.
type _LifecycleDisjointFromApiStatus = Assert<Equal<Extract<SaleLifecycle, `${ApiStatus}`>, never>>;

describe('route ↔ shared status contract', () => {
  it('keeps the sale-lifecycle union in sync between the schema and shared (compile-time)', () => {
    // The pin is the `Assert<...>` aliases above; this runtime check exists only
    // so vitest accepts the file and the type references are actually emitted.
    const sample: SchemaLifecycle = 'active';
    expect<SaleLifecycle>(sample).toBe('active');
    expect(saleStatusResponse.properties.status.enum).toEqual(['upcoming', 'active', 'ended']);
    // Reference the type aliases so an unused-type lint can't strip the pin.
    const pinned: [_LifecycleInSync, _LifecycleDisjointFromApiStatus] = [true, true];
    expect(pinned).toEqual([true, true]);
  });
});
