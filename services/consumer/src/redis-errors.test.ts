import { describe, expect, it } from 'vitest';
import { ReplyError } from 'ioredis';
import { redisErrorCode } from './redis-errors.js';

describe('redisErrorCode', () => {
  it('extracts the leading code token from a Redis reply error', () => {
    expect(redisErrorCode(new ReplyError("NOGROUP No such consumer group 'g'"))).toBe('NOGROUP');
    expect(redisErrorCode(new ReplyError('BUSYGROUP Consumer Group name already exists'))).toBe(
      'BUSYGROUP',
    );
  });

  it('never matches a non-Redis error that merely mentions a code in its text', () => {
    expect(redisErrorCode(new Error('db insert failed near NOGROUP marker'))).toBeNull();
    expect(redisErrorCode('NOGROUP as a plain string')).toBeNull();
    expect(redisErrorCode(undefined)).toBeNull();
  });

  it('returns null for replies whose first token is not an upper-case code', () => {
    expect(redisErrorCode(new ReplyError('wrongtype-ish lowercase reply'))).toBeNull();
  });
});
