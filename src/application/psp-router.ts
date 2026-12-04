import { PspUnavailableError } from '../domain/errors';
import { BreakerState, CircuitBreaker, PspGateway, PspResult, pspPreference } from '../domain/psp';
import { PspAttemptRecord } from './ports';

export interface PspRouterOptions {
  timeoutMs: number;
  failureThreshold: number;
  cooldownMs: number;
  now?: () => number;
}

export type Operation = PspAttemptRecord['operation'];

export type RoutedOutcome =
  | { kind: 'completed'; psp: string; result: PspResult; attempts: PspAttemptRecord[] }
  | { kind: 'unavailable'; attempts: PspAttemptRecord[] };

export interface PspHealth {
  name: string;
  breaker: BreakerState;
  consecutiveFailures: number;
}

type Call = (gateway: PspGateway) => Promise<PspResult>;

/**
 * Routes a payment operation to a PSP and fails over on TECHNICAL errors only.
 * A decline ("insufficient funds") is a healthy answer: retrying it on another PSP would double-charge risk
 * and mask real issuer decisions, so it is returned as-is.
 */
export class PspRouter {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly now: () => number;

  constructor(
    private readonly gateways: readonly PspGateway[],
    private readonly options: PspRouterOptions,
  ) {
    this.now = options.now ?? Date.now;
    for (const g of gateways) {
      this.breakers.set(g.name, new CircuitBreaker(options.failureThreshold, options.cooldownMs));
    }
  }

  /** New payments: try PSPs in preference order until one gives a definitive answer. */
  authorize(currency: string, call: Call): Promise<RoutedOutcome> {
    const order = pspPreference(
      currency,
      this.gateways.map((g) => g.name),
    );
    return this.tryInOrder('authorize', order, call);
  }

  /** Capture / refund must go to the PSP that holds the authorization: no failover possible. */
  onPsp(psp: string, operation: Operation, call: Call): Promise<RoutedOutcome> {
    return this.tryInOrder(operation, [psp], call);
  }

  health(): PspHealth[] {
    const now = this.now();
    return this.gateways.map((g) => {
      const b = this.breakers.get(g.name) as CircuitBreaker;
      return { name: g.name, breaker: b.state(now), consecutiveFailures: b.consecutiveFailures };
    });
  }

  private async tryInOrder(
    operation: Operation,
    order: readonly string[],
    call: Call,
  ): Promise<RoutedOutcome> {
    const attempts: PspAttemptRecord[] = [];
    for (const name of order) {
      const gateway = this.gateways.find((g) => g.name === name);
      const breaker = this.breakers.get(name);
      if (!gateway || !breaker) continue;
      if (!breaker.tryAcquire(this.now())) {
        attempts.push({
          psp: name,
          operation,
          outcome: 'skipped_breaker_open',
          detail: 'circuit open',
          latencyMs: 0,
        });
        continue;
      }
      const started = this.now();
      try {
        const result = await withTimeout(call(gateway), this.options.timeoutMs, name);
        breaker.recordSuccess();
        attempts.push({
          psp: name,
          operation,
          outcome: result.ok ? 'approved' : 'declined',
          detail: result.ok ? result.reference : `${result.code}: ${result.message}`,
          latencyMs: this.now() - started,
        });
        return { kind: 'completed', psp: name, result, attempts };
      } catch (error) {
        if (!(error instanceof PspUnavailableError)) throw error;
        breaker.recordFailure(this.now());
        attempts.push({
          psp: name,
          operation,
          outcome: 'unavailable',
          detail: error.message,
          latencyMs: this.now() - started,
        });
      }
    }
    return { kind: 'unavailable', attempts };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, psp: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PspUnavailableError(psp, `timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
