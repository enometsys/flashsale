/**
 * Runtime-narrowing parsers for raw Redis stream replies.
 *
 * ioredis types the stream commands as `unknown`-ish unions, and the previous
 * code asserted shapes with `as` casts — a silent lie if a reply ever doesn't
 * match (wrong RESP mode, a proxy, a future Redis change). These parsers
 * validate the shape and throw a *descriptive* error instead, which the
 * consumer's main loop logs and backs off on — loud beats subtly corrupted.
 */

export type StreamEntry = [id: string, fields: string[]];

export interface PendingEntry {
  id: string;
  consumer: string;
  idleMs: number;
  deliveries: number;
}

export interface AutoClaimReply {
  cursor: string;
  entries: StreamEntry[];
  /** PEL ids whose entries no longer exist in the stream (trimmed/XDEL'd). */
  deleted: string[];
}

function fail(command: string, reply: unknown): never {
  let rendered: string;
  try {
    rendered = JSON.stringify(reply) ?? String(reply);
  } catch {
    rendered = String(reply);
  }
  throw new TypeError(`unexpected ${command} reply shape: ${rendered.slice(0, 200)}`);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function parseEntries(v: unknown, command: string): StreamEntry[] {
  if (!Array.isArray(v)) fail(command, v);
  const entries: StreamEntry[] = [];
  for (const item of v) {
    // XCLAIM can interleave nils for entries deleted since the PEL snapshot.
    if (item === null) continue;
    if (!Array.isArray(item) || item.length < 2) fail(command, item);
    const [id, fields] = item as unknown[];
    if (typeof id !== 'string' || !isStringArray(fields)) fail(command, item);
    entries.push([id, fields]);
  }
  return entries;
}

/** `XREADGROUP ... STREAMS <key> >` → per-stream entry batches (null = no data). */
export function parseXReadGroupReply(
  reply: unknown,
): [stream: string, entries: StreamEntry[]][] | null {
  if (reply === null || reply === undefined) return null;
  if (!Array.isArray(reply)) fail('XREADGROUP', reply);
  return reply.map((item) => {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string') {
      fail('XREADGROUP', item);
    }
    return [item[0], parseEntries(item[1], 'XREADGROUP')];
  });
}

/** `XAUTOCLAIM` → [next-cursor, claimed entries, deleted ids] (3-tuple since Redis 7). */
export function parseXAutoClaimReply(reply: unknown): AutoClaimReply {
  if (!Array.isArray(reply) || typeof reply[0] !== 'string') fail('XAUTOCLAIM', reply);
  const deleted: unknown = reply[2] ?? [];
  if (!isStringArray(deleted)) fail('XAUTOCLAIM', reply);
  return { cursor: reply[0], entries: parseEntries(reply[1], 'XAUTOCLAIM'), deleted };
}

/** `XPENDING <key> <group> IDLE ... -` `+` `<count>` (extended form). */
export function parseXPendingExtended(reply: unknown): PendingEntry[] {
  if (reply === null || reply === undefined) return [];
  if (!Array.isArray(reply)) fail('XPENDING', reply);
  return reply.map((item) => {
    if (!Array.isArray(item) || item.length < 4) fail('XPENDING', item);
    const [id, consumer, idleMs, deliveries] = item as unknown[];
    if (
      typeof id !== 'string' ||
      typeof consumer !== 'string' ||
      typeof idleMs !== 'number' ||
      typeof deliveries !== 'number'
    ) {
      fail('XPENDING', item);
    }
    return { id, consumer, idleMs, deliveries };
  });
}

/** `XCLAIM` (without JUSTID) → the successfully claimed entries. */
export function parseXClaimReply(reply: unknown): StreamEntry[] {
  return parseEntries(reply ?? [], 'XCLAIM');
}

/** `XRANGE` → entries. */
export function parseXRangeReply(reply: unknown): StreamEntry[] {
  return parseEntries(reply ?? [], 'XRANGE');
}
