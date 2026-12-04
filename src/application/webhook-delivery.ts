import { DomainError } from '../domain/errors';
import { BackoffPolicy, backoffDelayMs, signPayload } from '../domain/webhook';
import {
  Clock,
  DeliveryJob,
  DeliveryStatus,
  OutboxEvent,
  UnitOfWork,
  WebhookDelivery,
  WebhookQueue,
  WebhookSender,
} from './ports';

export interface DeliveryOptions {
  maxAttempts: number;
  backoff: BackoffPolicy;
  timeoutMs: number;
}

/** The exact body that is signed and sent. Event ids are stable, so receivers can de-duplicate. */
export function eventBody(event: OutboxEvent): string {
  return JSON.stringify({
    id: `evt_${event.id}`,
    type: event.type,
    created: event.createdAt.toISOString(),
    data: event.payload,
  });
}

export class WebhookDeliveryService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly queue: WebhookQueue,
    private readonly sender: WebhookSender,
    private readonly options: DeliveryOptions,
    private readonly clock: Clock,
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * One attempt. Never throws for a failed delivery: a failure is state, recorded in the database and
   * followed either by a delayed re-enqueue (exponential backoff + jitter) or, after the last attempt,
   * by the dead-letter queue.
   */
  async process(job: DeliveryJob): Promise<'delivered' | 'retry' | 'dead' | 'skipped'> {
    const ctx = await this.uow.run((tx) => tx.webhooks.context(job.deliveryId));
    if (!ctx || ctx.delivery.status !== 'pending' || ctx.delivery.replays !== job.replays) {
      return 'skipped'; // duplicate job, already delivered, or superseded by a replay
    }
    const body = eventBody(ctx.event);
    const timestamp = Math.floor(this.clock().getTime() / 1000);
    let httpStatus: number | null = null;
    let error: string | null = null;
    try {
      const res = await this.sender.post({
        url: ctx.endpoint.url,
        body,
        timeoutMs: this.options.timeoutMs,
        headers: {
          'content-type': 'application/json',
          'x-payflow-event-id': `evt_${ctx.event.id}`,
          'x-payflow-delivery-attempt': String(job.attempt),
          'x-payflow-signature': signPayload(ctx.endpoint.secret, body, timestamp),
        },
      });
      httpStatus = res.status;
      if (res.status < 200 || res.status >= 300) error = `HTTP ${res.status}`;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }

    if (error === null) {
      await this.record(job, 'delivered', httpStatus, null, null);
      return 'delivered';
    }
    if (job.attempt >= this.options.maxAttempts) {
      await this.record(job, 'dead', httpStatus, error, null);
      await this.queue.deadLetter(job, error);
      return 'dead';
    }
    const delay = backoffDelayMs(job.attempt, this.options.backoff, this.random);
    const next = new Date(this.clock().getTime() + delay);
    await this.record(job, 'pending', httpStatus, error, next);
    await this.queue.enqueue({ ...job, attempt: job.attempt + 1 }, delay);
    return 'retry';
  }

  /** Operator action: put a dead delivery back in the queue with a fresh attempt budget. */
  async replay(deliveryId: number): Promise<WebhookDelivery> {
    const delivery = await this.uow.run((tx) => tx.webhooks.requeueDead(deliveryId));
    if (!delivery) {
      throw new DomainError('CONFLICT', `Delivery ${deliveryId} is not in the dead-letter queue`);
    }
    await this.queue.enqueue({ deliveryId, attempt: 1, replays: delivery.replays });
    return delivery;
  }

  list(status: DeliveryStatus | undefined, limit = 100): Promise<WebhookDelivery[]> {
    return this.uow.run((tx) => tx.webhooks.list({ status, limit }));
  }

  private record(
    job: DeliveryJob,
    status: DeliveryStatus,
    httpStatus: number | null,
    error: string | null,
    nextAttemptAt: Date | null,
  ): Promise<void> {
    return this.uow.run((tx) =>
      tx.webhooks.recordAttempt(job.deliveryId, {
        attempts: job.attempt,
        status,
        httpStatus,
        error,
        nextAttemptAt,
      }),
    );
  }
}
