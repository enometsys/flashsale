import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type Redis from 'ioredis';

/**
 * Identity verification for the flash sale.
 *
 * The brief lets a user "enter an identifier", but trusting a raw claim means a
 * single actor can mint unlimited identities and drain stock. So instead of
 * issuing a session for any asserted id, the server runs a verification
 * challenge: it generates a short-lived code, "delivers" it out of band, and
 * only issues the session once the caller proves they received it.
 *
 * Delivery is pluggable. With a real email/SMS provider the code never returns
 * to the client (`revealCodes = false`), so an attacker must control each
 * identifier's inbox — the real anti-abuse property. For local dev / the demo /
 * tests there is no provider, so `revealCodes = true` returns the code directly;
 * this keeps the flow runnable while the brute-force cap and per-IP rate limit
 * (applied at the route layer) still hold.
 */

const CODE_TTL_S = 600; // codes expire after 10 minutes
const CODE_DIGITS = 6;
const CODE_MODULO = 10 ** CODE_DIGITS;
/**
 * Cap verification attempts per (code instance, client IP). Scoping the counter
 * to the caller's IP means a third party spamming wrong codes burns *their own*
 * allowance, not the victim's — the victim's correct code still verifies.
 */
const MAX_VERIFY_ATTEMPTS = 5;
/**
 * Backstop across all IPs for one code instance, so a botnet can't brute-force
 * a 6-digit code by spreading guesses over many sources (30 / 10⁶ ≈ 0.003%).
 * A legitimate user locked out by this just requests a fresh code, which mints
 * a new nonce and therefore fresh counters.
 */
const MAX_CODE_ATTEMPTS = 30;

export interface VerificationDelivery {
  identifier: string;
  /** Present only when codes are revealed (mock delivery). */
  code?: string;
}

interface AuthLogger {
  info: (obj: Record<string, unknown>, msg?: string) => void;
  debug?: (obj: Record<string, unknown>, msg?: string) => void;
}

/** PII hygiene: `alice@example.com` → `al***@example.com` for info-level logs. */
function maskIdentifier(identifier: string): string {
  const at = identifier.indexOf('@');
  const local = at === -1 ? identifier : identifier.slice(0, at);
  const domain = at === -1 ? '' : identifier.slice(at);
  return `${local.slice(0, 2)}***${domain}`;
}

export class AuthService {
  constructor(
    /** Only generic commands are used — the Lua-extended client is not required. */
    private readonly redis: Redis,
    /** Reveal codes to the caller/log — mock delivery. MUST be false in production. */
    private readonly revealCodes: boolean,
    private readonly logger?: AuthLogger,
  ) {}

  private codeKey(identifier: string): string {
    return `auth:verify:code:${identifier}`;
  }

  private attemptsKey(nonce: string, scope: string): string {
    return `auth:verify:attempts:${nonce}:${scope}`;
  }

  /**
   * Issue a fresh verification code for `identifier` and "deliver" it. The code
   * is stored alongside a random nonce; attempt counters are keyed on the nonce,
   * so issuing a new code automatically starts from a clean attempt budget (and
   * the old code's counters just expire).
   */
  async requestCode(identifier: string): Promise<VerificationDelivery> {
    const code = String(randomInt(0, CODE_MODULO)).padStart(CODE_DIGITS, '0');
    const nonce = randomBytes(8).toString('hex');
    await this.redis.set(this.codeKey(identifier), `${nonce}:${code}`, 'EX', CODE_TTL_S);

    // Mock delivery: a real system would email/SMS the code here. We log it (and
    // optionally hand it back) so the flow is exercisable without a provider.
    // The identifier is masked at info level (PII); the raw value is debug-only.
    this.logger?.info(
      { identifier: maskIdentifier(identifier), code: this.revealCodes ? code : '******' },
      'verification code issued',
    );
    this.logger?.debug?.({ identifier }, 'verification code issued (raw identifier)');
    return this.revealCodes ? { identifier, code } : { identifier };
  }

  /**
   * Verify a submitted code. Enforces a per-(code, IP) attempt cap plus a
   * global per-code backstop, compares in constant time, and consumes the code
   * on success so it can't be replayed.
   */
  async verifyCode(identifier: string, code: string, clientIp: string): Promise<boolean> {
    const stored = await this.redis.get(this.codeKey(identifier));
    if (!stored) {
      return false;
    }
    const sep = stored.indexOf(':');
    const nonce = stored.slice(0, sep);
    const expected = stored.slice(sep + 1);

    const [globalAttempts, ipAttempts] = await Promise.all([
      this.bumpAttempts(this.attemptsKey(nonce, 'all')),
      this.bumpAttempts(this.attemptsKey(nonce, `ip:${clientIp}`)),
    ]);
    if (globalAttempts > MAX_CODE_ATTEMPTS || ipAttempts > MAX_VERIFY_ATTEMPTS) {
      return false;
    }

    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(code, 'utf8');
    const ok = a.length === b.length && timingSafeEqual(a, b);
    if (ok) {
      await this.redis.del(
        this.codeKey(identifier),
        this.attemptsKey(nonce, 'all'),
        this.attemptsKey(nonce, `ip:${clientIp}`),
      );
    }
    return ok;
  }

  /** Atomically increment an attempt counter, bounding its lifetime to the code's. */
  private async bumpAttempts(key: string): Promise<number> {
    const attempts = await this.redis.incr(key);
    if (attempts === 1) {
      await this.redis.expire(key, CODE_TTL_S);
    }
    return attempts;
  }
}
