import { Kysely, sql } from 'kysely';
import { IdempotencyDecision, IdempotencyStore, Tx, UnitOfWork } from '../../application/ports';
import { DomainError } from '../../domain/errors';
import { Database } from './schema';
import {
  KyselyOutboxRepository,
  KyselyPaymentRepository,
  KyselyWebhookRepository,
} from './repositories';

export class KyselyUnitOfWork implements UnitOfWork {
  constructor(private readonly db: Kysely<Database>) {}

  run<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction().execute((trx) =>
      work({
        payments: new KyselyPaymentRepository(trx),
        outbox: new KyselyOutboxRepository(trx),
        webhooks: new KyselyWebhookRepository(trx),
      }),
    );
  }
}

/**
 * Claims happen OUTSIDE any business transaction and commit immediately, so a concurrent duplicate sees
 * the claim at once. The primary key (scope, key) is what makes "exactly one winner" a database fact.
 */
export class PgIdempotencyStore implements IdempotencyStore {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly lockTtlMs: number,
  ) {}

  async begin(scope: string, key: string, requestHash: string): Promise<IdempotencyDecision> {
    const claimed = await this.db
      .insertInto('idempotency_keys')
      .values({ scope, key, request_hash: requestHash, state: 'in_progress' } as never)
      .onConflict((oc) => oc.columns(['scope', 'key']).doNothing())
      .returning('key')
      .executeTakeFirst();
    if (claimed) return { kind: 'proceed' };

    const existing = await this.db
      .selectFrom('idempotency_keys')
      .selectAll()
      .where('scope', '=', scope)
      .where('key', '=', key)
      .executeTakeFirst();
    if (!existing) return this.begin(scope, key, requestHash); // released between the two statements
    if (existing.request_hash !== requestHash) {
      throw new DomainError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different request',
      );
    }
    if (existing.state === 'completed') {
      return {
        kind: 'replay',
        status: existing.response_status as number,
        body: existing.response_body,
      };
    }
    // in_progress: take over only if the previous holder is presumed dead (crashed mid-request)
    const takenOver = await this.db
      .updateTable('idempotency_keys')
      .set({ created_at: sql<Date>`now()` })
      .where('scope', '=', scope)
      .where('key', '=', key)
      .where('state', '=', 'in_progress')
      .where(sql<boolean>`created_at < now() - (${this.lockTtlMs} * interval '1 millisecond')`)
      .returning('key')
      .executeTakeFirst();
    if (takenOver) return { kind: 'proceed' };
    throw new DomainError(
      'IDEMPOTENCY_IN_PROGRESS',
      'A request with this Idempotency-Key is still being processed',
    );
  }

  async complete(scope: string, key: string, status: number, body: unknown): Promise<void> {
    await this.db
      .updateTable('idempotency_keys')
      .set({ state: 'completed', response_status: status, response_body: JSON.stringify(body) })
      .where('scope', '=', scope)
      .where('key', '=', key)
      .execute();
  }

  async release(scope: string, key: string): Promise<void> {
    await this.db
      .deleteFrom('idempotency_keys')
      .where('scope', '=', scope)
      .where('key', '=', key)
      .where('state', '=', 'in_progress')
      .execute();
  }
}
