import { describe, expect, it } from 'vitest';
import {
  parseXAutoClaimReply,
  parseXClaimReply,
  parseXPendingExtended,
  parseXRangeReply,
  parseXReadGroupReply,
} from './stream-replies.js';

const ENTRY = ['1-0', ['user', 'alice', 'rid', 'r1']] as const;

describe('parseXReadGroupReply', () => {
  it('parses the real reply shape', () => {
    const res = parseXReadGroupReply([['sale:{s}:orders', [ENTRY]]]);
    expect(res).toEqual([['sale:{s}:orders', [['1-0', ['user', 'alice', 'rid', 'r1']]]]]);
  });

  it('passes through the no-data null', () => {
    expect(parseXReadGroupReply(null)).toBeNull();
  });

  it('throws loudly (not silently mis-reads) on a malformed reply', () => {
    expect(() => parseXReadGroupReply('OK')).toThrow(/XREADGROUP/);
    expect(() => parseXReadGroupReply([['stream', [['1-0', [1, 2]]]]])).toThrow(/XREADGROUP/);
  });
});

describe('parseXAutoClaimReply', () => {
  it('parses the Redis 7 three-tuple including deleted ids', () => {
    const res = parseXAutoClaimReply(['0-0', [ENTRY], ['9-9']]);
    expect(res).toEqual({
      cursor: '0-0',
      entries: [['1-0', ['user', 'alice', 'rid', 'r1']]],
      deleted: ['9-9'],
    });
  });

  it('tolerates a missing third element (pre-7 two-tuple)', () => {
    expect(parseXAutoClaimReply(['0-0', []]).deleted).toEqual([]);
  });

  it('throws on a missing cursor', () => {
    expect(() => parseXAutoClaimReply([null, []])).toThrow(/XAUTOCLAIM/);
  });
});

describe('parseXPendingExtended', () => {
  it('parses [id, consumer, idle, deliveries] rows', () => {
    expect(parseXPendingExtended([['1-0', 'c1', 5000, 3]])).toEqual([
      { id: '1-0', consumer: 'c1', idleMs: 5000, deliveries: 3 },
    ]);
  });

  it('treats null (no pending) as empty', () => {
    expect(parseXPendingExtended(null)).toEqual([]);
  });

  it('throws when a row has the wrong arity or types', () => {
    expect(() => parseXPendingExtended([['1-0', 'c1']])).toThrow(/XPENDING/);
    expect(() => parseXPendingExtended([['1-0', 'c1', '5000', '3']])).toThrow(/XPENDING/);
  });
});

describe('parseXClaimReply', () => {
  it('skips nil entries interleaved for concurrently deleted messages', () => {
    expect(parseXClaimReply([null, ENTRY])).toEqual([['1-0', ['user', 'alice', 'rid', 'r1']]]);
  });

  it('throws on non-entry items', () => {
    expect(() => parseXClaimReply(['1-0'])).toThrow(/XCLAIM/);
  });
});

describe('parseXRangeReply', () => {
  it('parses entries and treats nil as empty', () => {
    expect(parseXRangeReply([ENTRY])).toEqual([['1-0', ['user', 'alice', 'rid', 'r1']]]);
    expect(parseXRangeReply(null)).toEqual([]);
  });
});
