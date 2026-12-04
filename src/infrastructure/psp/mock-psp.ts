import { randomUUID } from 'node:crypto';
import { PspUnavailableError } from '../../domain/errors';
import { PspGateway, PspMode, PspResult } from '../../domain/psp';
import { PspControl } from '../../application/ports';

export interface MockPspCall {
  operation: 'authorize' | 'capture' | 'refund';
  idempotencyKey: string;
}

/**
 * A fake PSP with the behaviours that matter for orchestration:
 *   - card tokens drive outcomes like a real sandbox (tok_ok, tok_declined, tok_expired)
 *   - mode `down` throws a technical error, `slow` answers after `slowMs` (-> timeout upstream)
 *   - it is idempotent on `idempotencyKey`, like Stripe / iyzico: a retried call returns the first result
 */
export class MockPsp implements PspGateway, PspControl {
  readonly calls: MockPspCall[] = [];
  private currentMode: PspMode = 'up';
  private readonly seen = new Map<string, PspResult>();

  constructor(
    readonly name: string,
    private readonly refPrefix: string,
    private readonly slowMs = 10_000,
  ) {}

  mode(): PspMode {
    return this.currentMode;
  }
  setMode(mode: PspMode): void {
    this.currentMode = mode;
  }

  /** Number of times the PSP actually processed (not replayed) an operation. */
  processed(operation: MockPspCall['operation']): number {
    return [...this.seen.keys()].filter((k) => k.includes(`:${operation}`)).length;
  }

  authorize(req: {
    idempotencyKey: string;
    amount: number;
    currency: string;
    cardToken: string;
  }): Promise<PspResult> {
    return this.handle('authorize', req.idempotencyKey, () => {
      switch (req.cardToken) {
        case 'tok_declined':
          return {
            ok: false,
            code: 'insufficient_funds',
            message: 'The card has insufficient funds',
          };
        case 'tok_expired':
          return { ok: false, code: 'expired_card', message: 'The card has expired' };
        default:
          return { ok: true, reference: `${this.refPrefix}_${randomUUID().slice(0, 8)}` };
      }
    });
  }

  capture(req: { idempotencyKey: string; reference: string; amount: number }): Promise<PspResult> {
    return this.handle('capture', req.idempotencyKey, () => ({
      ok: true,
      reference: req.reference,
    }));
  }

  refund(req: { idempotencyKey: string; reference: string; amount: number }): Promise<PspResult> {
    return this.handle('refund', req.idempotencyKey, () => ({
      ok: true,
      reference: `${req.reference}_rf`,
    }));
  }

  private async handle(
    operation: MockPspCall['operation'],
    idempotencyKey: string,
    decide: () => PspResult,
  ): Promise<PspResult> {
    this.calls.push({ operation, idempotencyKey });
    if (this.currentMode === 'down') {
      throw new PspUnavailableError(this.name, `${this.name}: connection refused`);
    }
    if (this.currentMode === 'slow') await new Promise((r) => setTimeout(r, this.slowMs));
    const prior = this.seen.get(idempotencyKey);
    if (prior) return prior;
    const result = decide();
    this.seen.set(idempotencyKey, result);
    return result;
  }
}
