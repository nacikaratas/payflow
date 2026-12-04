import { createHash } from 'node:crypto';
import { IdempotencyStore } from './ports';

export interface IdempotentResult<T> {
  status: number;
  body: T;
  replayed: boolean;
}

/**
 * Wraps a mutating use-case so that retrying with the same Idempotency-Key returns the ORIGINAL response
 * instead of executing again. Only successful results are stored; a failed attempt releases the key so
 * the client can retry after fixing the problem (e.g. a PSP outage).
 */
export class IdempotentExecutor {
  constructor(private readonly store: IdempotencyStore) {}

  async execute<T>(
    scope: string,
    key: string,
    request: unknown,
    work: () => Promise<{ status: number; body: T }>,
  ): Promise<IdempotentResult<T>> {
    const hash = createHash('sha256')
      .update(JSON.stringify(request ?? null))
      .digest('hex');
    const decision = await this.store.begin(scope, key, hash);
    if (decision.kind === 'replay') {
      return { status: decision.status, body: decision.body as T, replayed: true };
    }
    try {
      const result = await work();
      await this.store.complete(scope, key, result.status, result.body);
      return { ...result, replayed: false };
    } catch (error) {
      await this.store.release(scope, key);
      throw error;
    }
  }
}
