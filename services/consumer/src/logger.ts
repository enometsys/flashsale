import { pino, type Logger } from 'pino';

/**
 * Structured, leveled logging (pino — same family as the server's Fastify
 * logger). Levels matter operationally here: `error` is reserved for the two
 * alert-worthy events (duplicate-user ANOMALY, pending-entry DATA LOSS) so a
 * pipeline can page on level instead of string-matching shouting prefixes;
 * `warn` covers dead-lettering and reclaims; `info` is lifecycle chatter.
 */
export type ConsumerLogger = Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>;

export function createLogger(name: string, level = 'info'): Logger {
  return pino({ name, level });
}
