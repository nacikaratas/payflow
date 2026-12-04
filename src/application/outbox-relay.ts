import { Logger } from '@nestjs/common';
import { UnitOfWork, WebhookQueue } from './ports';

export interface RelayOptions {
  batchSize: number;
  pollIntervalMs: number;
  /** A pending delivery overdue by this long is assumed to have lost its queue job (e.g. Redis flushed). */
  stalledAfterMs: number;
}

/**
 * Transactional-outbox relay. Delivery guarantee: AT LEAST ONCE.
 *
 *   BEGIN
 *     claim a batch FOR UPDATE SKIP LOCKED          <- many relays can run, batches never overlap
 *     fan out into webhook_deliveries (idempotent)  <- UNIQUE(outbox_id, endpoint_id)
 *     enqueue jobs                                  <- jobId is deterministic, so a re-enqueue is a no-op
 *     mark published
 *   COMMIT
 *
 * Crash before COMMIT: the batch is re-claimed and re-processed; the unique constraint and the job id make
 * that harmless. Crash after COMMIT: everything is already durable.
 */
export class OutboxRelay {
  private readonly logger = new Logger('OutboxRelay');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly queue: WebhookQueue,
    private readonly options: RelayOptions,
  ) {}

  /** Processes one batch. Returns how many outbox events were published. */
  async relayOnce(): Promise<number> {
    return this.uow.run(async (tx) => {
      const events = await tx.outbox.claimUnpublished(this.options.batchSize);
      if (events.length === 0) return 0;
      const endpoints = await tx.webhooks.activeEndpoints();
      const pairs = events.flatMap((e) =>
        endpoints.map((endpoint) => ({ outboxId: e.id, endpointId: endpoint.id })),
      );
      const deliveries = await tx.webhooks.createDeliveries(pairs);
      for (const d of deliveries) {
        await this.queue.enqueue({ deliveryId: d.id, attempt: d.attempts + 1, replays: d.replays });
      }
      await tx.outbox.markPublished(events.map((e) => e.id));
      return events.length;
    });
  }

  /** Re-enqueues deliveries whose job disappeared. Job ids are deterministic, so live jobs are not duplicated. */
  async requeueStalled(): Promise<number> {
    const stalled = await this.uow.run((tx) =>
      tx.webhooks.stalled(this.options.stalledAfterMs, this.options.batchSize),
    );
    for (const d of stalled) {
      await this.queue.enqueue({ deliveryId: d.id, attempt: d.attempts + 1, replays: d.replays });
    }
    return stalled.length;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    let tick = 0;
    const loop = async (): Promise<void> => {
      if (!this.running) return;
      let delay = this.options.pollIntervalMs;
      try {
        const n = await this.relayOnce();
        if (n === this.options.batchSize) delay = 0; // backlog: keep draining without sleeping
        if (++tick % 20 === 0) await this.requeueStalled();
      } catch (error) {
        this.logger.error(error instanceof Error ? error.message : String(error));
      }
      if (this.running) this.timer = setTimeout(() => void loop(), delay);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
}
