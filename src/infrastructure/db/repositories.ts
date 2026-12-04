import { Kysely, Selectable, sql } from 'kysely';
import { Payment } from '../../domain/payment';
import {
  DeliveryContext,
  DeliveryStatus,
  OutboxEvent,
  OutboxRepository,
  OutboxStats,
  PaymentRepository,
  PspAttemptRecord,
  StoredPspAttempt,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookRepository,
} from '../../application/ports';
import { Database, PaymentsTable } from './schema';

const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));

function toPayment(r: Selectable<PaymentsTable>): Payment {
  return {
    id: r.id,
    amount: r.amount,
    currency: r.currency,
    status: r.status as Payment['status'],
    cardToken: r.card_token,
    orderRef: r.order_ref,
    psp: r.psp,
    pspReference: r.psp_reference,
    capturedAmount: r.captured_amount,
    refundedAmount: r.refunded_amount,
    failureCode: r.failure_code,
    failureMessage: r.failure_message,
    version: r.version,
    createdAt: toDate(r.created_at),
    updatedAt: toDate(r.updated_at),
  };
}

export class KyselyPaymentRepository implements PaymentRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async insert(p: Payment): Promise<void> {
    await this.db
      .insertInto('payments')
      .values({
        id: p.id,
        amount: p.amount,
        currency: p.currency,
        status: p.status,
        card_token: p.cardToken,
        order_ref: p.orderRef,
        psp: p.psp,
        psp_reference: p.pspReference,
        captured_amount: p.capturedAmount,
        refunded_amount: p.refundedAmount,
        failure_code: p.failureCode,
        failure_message: p.failureMessage,
        version: p.version,
        created_at: p.createdAt,
        updated_at: p.updatedAt,
      })
      .execute();
  }

  async findById(id: string): Promise<Payment | null> {
    const r = await this.db
      .selectFrom('payments')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return r ? toPayment(r) : null;
  }

  async findByIdForUpdate(id: string): Promise<Payment | null> {
    const r = await this.db
      .selectFrom('payments')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    return r ? toPayment(r) : null;
  }

  async save(p: Payment): Promise<void> {
    const res = await this.db
      .updateTable('payments')
      .set({
        status: p.status,
        psp: p.psp,
        psp_reference: p.pspReference,
        captured_amount: p.capturedAmount,
        refunded_amount: p.refundedAmount,
        failure_code: p.failureCode,
        failure_message: p.failureMessage,
        version: p.version,
        updated_at: p.updatedAt,
      })
      .where('id', '=', p.id)
      .where('version', '=', p.version - 1)
      .executeTakeFirst();
    if (res.numUpdatedRows !== 1n) {
      throw new Error(
        `Optimistic lock failed for payment ${p.id} (expected version ${p.version - 1})`,
      );
    }
  }

  async list(limit: number): Promise<Payment[]> {
    const rows = await this.db
      .selectFrom('payments')
      .selectAll()
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute();
    return rows.map(toPayment);
  }

  async addAttempts(paymentId: string, attempts: PspAttemptRecord[]): Promise<void> {
    if (attempts.length === 0) return;
    await this.db
      .insertInto('psp_attempts')
      .values(
        attempts.map((a) => ({
          payment_id: paymentId,
          psp: a.psp,
          operation: a.operation,
          outcome: a.outcome,
          detail: a.detail,
          latency_ms: a.latencyMs,
        })),
      )
      .execute();
  }

  async attempts(paymentId: string): Promise<StoredPspAttempt[]> {
    const rows = await this.db
      .selectFrom('psp_attempts')
      .selectAll()
      .where('payment_id', '=', paymentId)
      .orderBy('id')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      psp: r.psp,
      operation: r.operation as StoredPspAttempt['operation'],
      outcome: r.outcome as StoredPspAttempt['outcome'],
      detail: r.detail,
      latencyMs: r.latency_ms,
      createdAt: toDate(r.created_at),
    }));
  }
}

export class KyselyOutboxRepository implements OutboxRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async append(e: { aggregateId: string; type: string; payload: Record<string, unknown> }) {
    await this.db
      .insertInto('outbox')
      .values({
        aggregate_id: e.aggregateId,
        type: e.type,
        payload: JSON.stringify(e.payload),
        created_at: undefined,
        published_at: null,
      })
      .execute();
  }

  async claimUnpublished(limit: number): Promise<OutboxEvent[]> {
    const rows = await this.db
      .selectFrom('outbox')
      .selectAll()
      .where('published_at', 'is', null)
      .orderBy('id')
      .limit(limit)
      .forUpdate()
      .skipLocked()
      .execute();
    return rows.map(toEvent);
  }

  async markPublished(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db
      .updateTable('outbox')
      .set({ published_at: sql<Date>`now()` })
      .where('id', 'in', ids)
      .execute();
  }

  async forAggregate(aggregateId: string) {
    const rows = await this.db
      .selectFrom('outbox')
      .selectAll()
      .where('aggregate_id', '=', aggregateId)
      .orderBy('id')
      .execute();
    return rows.map((r) => ({ ...toEvent(r), publishedAt: r.published_at }));
  }

  async stats(): Promise<OutboxStats> {
    const { rows } = await sql<{ pending: string; age_ms: string | null }>`
      SELECT count(*) AS pending,
             (EXTRACT(EPOCH FROM now() - min(created_at)) * 1000)::bigint AS age_ms
        FROM outbox WHERE published_at IS NULL`.execute(this.db);
    return {
      pending: Number(rows[0]?.pending ?? 0),
      oldestPendingAgeMs: Number(rows[0]?.age_ms ?? 0),
    };
  }
}

function toEvent(r: {
  id: number;
  aggregate_id: string;
  type: string;
  payload: unknown;
  created_at: Date | string;
}): OutboxEvent {
  return {
    id: Number(r.id),
    aggregateId: r.aggregate_id,
    type: r.type,
    payload: r.payload as Record<string, unknown>,
    createdAt: toDate(r.created_at),
  };
}

interface DeliveryRow {
  id: number;
  outbox_id: number;
  endpoint_id: string;
  status: string;
  attempts: number;
  replays: number;
  last_status: number | null;
  last_error: string | null;
  next_attempt_at: Date | null;
  delivered_at: Date | null;
  created_at: Date | string;
  url?: string;
  event_type?: string;
}

function toDelivery(r: DeliveryRow): WebhookDelivery {
  return {
    id: Number(r.id),
    outboxId: Number(r.outbox_id),
    endpointId: r.endpoint_id,
    endpointUrl: r.url ?? '',
    eventType: r.event_type ?? '',
    status: r.status as DeliveryStatus,
    attempts: r.attempts,
    replays: r.replays,
    lastStatus: r.last_status,
    lastError: r.last_error,
    nextAttemptAt: r.next_attempt_at,
    deliveredAt: r.delivered_at,
    createdAt: toDate(r.created_at),
  };
}

const DELIVERY_SELECT = sql`
  SELECT d.*, e.url, o.type AS event_type
    FROM webhook_deliveries d
    JOIN webhook_endpoints e ON e.id = d.endpoint_id
    JOIN outbox o ON o.id = d.outbox_id`;

export class KyselyWebhookRepository implements WebhookRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async createEndpoint(e: WebhookEndpoint): Promise<void> {
    await this.db
      .insertInto('webhook_endpoints')
      .values({ id: e.id, url: e.url, secret: e.secret, active: e.active, created_at: e.createdAt })
      .execute();
  }

  async endpoints(): Promise<WebhookEndpoint[]> {
    const rows = await this.db
      .selectFrom('webhook_endpoints')
      .selectAll()
      .orderBy('created_at')
      .execute();
    return rows.map(toEndpoint);
  }

  async activeEndpoints(): Promise<WebhookEndpoint[]> {
    const rows = await this.db
      .selectFrom('webhook_endpoints')
      .selectAll()
      .where('active', '=', true)
      .orderBy('created_at')
      .execute();
    return rows.map(toEndpoint);
  }

  async createDeliveries(
    pairs: { outboxId: number; endpointId: string }[],
  ): Promise<WebhookDelivery[]> {
    if (pairs.length === 0) return [];
    // ON CONFLICT DO UPDATE (no-op assignment) so RETURNING also yields the rows that already existed.
    const rows = await this.db
      .insertInto('webhook_deliveries')
      .values(pairs.map((p) => ({ outbox_id: p.outboxId, endpoint_id: p.endpointId })) as never)
      .onConflict((oc) =>
        oc.constraint('webhook_deliveries_event_endpoint_key').doUpdateSet({
          outbox_id: (eb) => eb.ref('excluded.outbox_id'),
        }),
      )
      .returningAll()
      .execute();
    return rows.map((r) => toDelivery(r as DeliveryRow));
  }

  async context(deliveryId: number): Promise<DeliveryContext | null> {
    const { rows } = await sql<DeliveryRow>`${DELIVERY_SELECT} WHERE d.id = ${deliveryId}`.execute(
      this.db,
    );
    const row = rows[0];
    if (!row) return null;
    const delivery = toDelivery(row);
    const endpoint = await this.db
      .selectFrom('webhook_endpoints')
      .selectAll()
      .where('id', '=', delivery.endpointId)
      .executeTakeFirstOrThrow();
    const event = await this.db
      .selectFrom('outbox')
      .selectAll()
      .where('id', '=', delivery.outboxId)
      .executeTakeFirstOrThrow();
    return { delivery, endpoint: toEndpoint(endpoint), event: toEvent(event) };
  }

  async recordAttempt(
    id: number,
    r: {
      attempts: number;
      status: DeliveryStatus;
      httpStatus: number | null;
      error: string | null;
      nextAttemptAt: Date | null;
    },
  ): Promise<void> {
    await this.db
      .updateTable('webhook_deliveries')
      .set({
        attempts: r.attempts,
        status: r.status,
        last_status: r.httpStatus,
        last_error: r.error,
        next_attempt_at: r.nextAttemptAt,
        delivered_at: r.status === 'delivered' ? sql<Date>`now()` : null,
      })
      .where('id', '=', id)
      .execute();
  }

  async requeueDead(id: number): Promise<WebhookDelivery | null> {
    const row = await this.db
      .updateTable('webhook_deliveries')
      .set({
        status: 'pending',
        attempts: 0,
        replays: sql<number>`replays + 1`,
        next_attempt_at: null,
        last_error: null,
      })
      .where('id', '=', id)
      .where('status', '=', 'dead')
      .returningAll()
      .executeTakeFirst();
    return row ? toDelivery(row as DeliveryRow) : null;
  }

  async list(filter: { status?: DeliveryStatus; limit: number }): Promise<WebhookDelivery[]> {
    const where = filter.status ? sql`WHERE d.status = ${filter.status}` : sql``;
    const { rows } = await sql<DeliveryRow>`${DELIVERY_SELECT} ${where}
      ORDER BY d.id DESC LIMIT ${filter.limit}`.execute(this.db);
    return rows.map(toDelivery);
  }

  async counts(): Promise<Record<DeliveryStatus, number>> {
    const rows = await this.db
      .selectFrom('webhook_deliveries')
      .select(['status', sql<string>`count(*)`.as('n')])
      .groupBy('status')
      .execute();
    const out: Record<DeliveryStatus, number> = { pending: 0, delivered: 0, dead: 0 };
    for (const r of rows) out[r.status as DeliveryStatus] = Number(r.n);
    return out;
  }

  async stalled(olderThanMs: number, limit: number): Promise<WebhookDelivery[]> {
    const { rows } = await sql<DeliveryRow>`${DELIVERY_SELECT}
      WHERE d.status = 'pending'
        AND COALESCE(d.next_attempt_at, d.created_at) < now() - (${olderThanMs} * interval '1 millisecond')
      ORDER BY d.id LIMIT ${limit}`.execute(this.db);
    return rows.map(toDelivery);
  }
}

function toEndpoint(r: {
  id: string;
  url: string;
  secret: string;
  active: boolean;
  created_at: Date | string;
}): WebhookEndpoint {
  return {
    id: r.id,
    url: r.url,
    secret: r.secret,
    active: r.active,
    createdAt: toDate(r.created_at),
  };
}
