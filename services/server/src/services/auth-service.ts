import { randomInt, timingSafeEqual } from 'node:crypto';
import type { PurchaseRedis } from '../redis.js';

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
/** Cap verification attempts per code so a 6-digit code can't be brute forced. */
const MAX_VERIFY_ATTEMPTS = 5;

export interface VerificationDelivery {
  identifier: string;
  /** Present only when codes are revealed (mock delivery). */
  code?: string;
}

interface AuthLogger {
  info: (obj: Record<string, unknown>, msg?: string) => void;
}

export class AuthService {
  constructor(
    private readonly redis: PurchaseRedis,
    /** Reveal codes to the caller/log — mock delivery. MUST be false in production. */
    private readonly revealCodes: boolean,
    private readonly logger?: AuthLogger,
  ) {}

  private codeKey(identifier: string): string {
    return `auth:verify:code:${identifier}`;
  }

  private attemptsKey(identifier: string): string {
    return `auth:verify:attempts:${identifier}`;
  }

  /**
   * Issue a fresh verification code for `identifier` and "deliver" it. Overwrites
   * any outstanding code and resets the attempt counter.
   */
  async requestCode(identifier: string): Promise<VerificationDelivery> {
    const code = String(randomInt(0, CODE_MODULO)).padStart(CODE_DIGITS, '0');
    await this.redis
      .multi()
      .set(this.codeKey(identifier), code, 'EX', CODE_TTL_S)
      .del(this.attemptsKey(identifier))
      .exec();

    // Mock delivery: a real system would email/SMS the code here. We log it (and
    // optionally hand it back) so the flow is exercisable without a provider.
    this.logger?.info(
      { identifier, code: this.revealCodes ? code : '******' },
      'verification code issued',
    );
    return this.revealCodes ? { identifier, code } : { identifier };
  }

  /**
   * Verify a submitted code. Enforces a per-code attempt cap, compares in
   * constant time, and consumes the code on success so it can't be replayed.
   */
  async verifyCode(identifier: string, code: string): Promise<boolean> {
    const attempts = await this.redis.incr(this.attemptsKey(identifier));
    if (attempts === 1) {
      await this.redis.expire(this.attemptsKey(identifier), CODE_TTL_S);
    }
    if (attempts > MAX_VERIFY_ATTEMPTS) {
      return false;
    }

    const stored = await this.redis.get(this.codeKey(identifier));
    if (!stored) {
      return false;
    }

    const a = Buffer.from(stored, 'utf8');
    const b = Buffer.from(code, 'utf8');
    const ok = a.length === b.length && timingSafeEqual(a, b);
    if (ok) {
      await this.redis.del(this.codeKey(identifier), this.attemptsKey(identifier));
    }
    return ok;
  }
}
