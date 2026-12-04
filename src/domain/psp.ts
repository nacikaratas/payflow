/** Outcome of a PSP call that reached the PSP. Technical failures are thrown as PspUnavailableError. */
export type PspResult =
  { ok: true; reference: string } | { ok: false; code: string; message: string };

export interface PspGateway {
  readonly name: string;
  authorize(req: {
    idempotencyKey: string;
    amount: number;
    currency: string;
    cardToken: string;
  }): Promise<PspResult>;
  capture(req: { idempotencyKey: string; reference: string; amount: number }): Promise<PspResult>;
  refund(req: { idempotencyKey: string; reference: string; amount: number }): Promise<PspResult>;
}

export type PspMode = 'up' | 'down' | 'slow';

/**
 * Which PSPs to try, in order, for a currency. Local currency goes to the local acquirer first
 * (cheaper, higher approval rate); everything else prefers the international one.
 */
export function pspPreference(currency: string, all: readonly string[]): string[] {
  const preferred = currency.toUpperCase() === 'TRY' ? 'iyzisim' : 'stripesim';
  return [preferred, ...all.filter((n) => n !== preferred)].filter((n) => all.includes(n));
}

export type BreakerState = 'closed' | 'open' | 'half_open';

/**
 * Circuit breaker: after `failureThreshold` consecutive technical failures the PSP is skipped for
 * `cooldownMs`; then exactly one probe is allowed (half-open). Time is injected for deterministic tests.
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  private probing = false;

  constructor(
    private readonly failureThreshold: number,
    private readonly cooldownMs: number,
  ) {}

  state(nowMs: number): BreakerState {
    if (this.openedAt === null) return 'closed';
    return nowMs - this.openedAt >= this.cooldownMs ? 'half_open' : 'open';
  }

  /** True if a call may be attempted. In half-open only the first caller gets the probe. */
  tryAcquire(nowMs: number): boolean {
    const state = this.state(nowMs);
    if (state === 'closed') return true;
    if (state === 'open') return false;
    if (this.probing) return false;
    this.probing = true;
    return true;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedAt = null;
    this.probing = false;
  }

  recordFailure(nowMs: number): void {
    this.probing = false;
    this.failures += 1;
    if (this.failures >= this.failureThreshold || this.openedAt !== null) this.openedAt = nowMs;
  }

  get consecutiveFailures(): number {
    return this.failures;
  }
}
