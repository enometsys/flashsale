import { ReplyError } from 'ioredis';

/**
 * Extract the Redis error code ("NOGROUP", "BUSYGROUP", ...) from a server
 * reply error. Redis prefixes every -ERR reply with an upper-case code token;
 * ioredis surfaces it as the first word of a ReplyError's message but provides
 * no structured field. Matching the parsed token — rather than
 * `message.includes('NOGROUP')` — means a Postgres error whose text merely
 * mentions a code can never be mistaken for a Redis reply.
 */
export function redisErrorCode(err: unknown): string | null {
  if (!(err instanceof ReplyError)) return null;
  const token = (err as Error).message.split(' ', 1)[0];
  return /^[A-Z]+$/.test(token) ? token : null;
}
