import { Logger } from '@nestjs/common';
import { DeliveryJob, UnitOfWork, WebhookQueue } from './ports';

export interface RelayOptions {
  batchSize: number;
  pollIntervalMs: number;
  /** A pending delivery overdue by this long is assumed to have no queue job (crash or Redis flush). */
  stalledAfterMs: number;
}

/**
 * Transactional-outbox relay. Delivery guarantee: AT LEAST ONCE.
 *
 *   BEGIN
 *     claim a batch FOR UPDATE SKIP LOCKED          <- many relays can run, batches never overlap
 *     fan out into webhook_deliveries (idempotent)  <- UNIQUE(outbox_id, endpoint_id)
 *     mark published
 *   COMMIT
 *   enqueue one job per delivery                    <- AFTER the commit, see below
 *
 * Why enqueue after COMMIT: a worker may pick a job up within a millisecond. If the job were enqueued
 * inside the transaction, the worker could look for a delivery row that is not visible yet and drop it.
 *
 * Crash between COMMIT and enqueue: the delivery rows are durable and `pending`, but have no job.
 * `requeueStalled()` finds such rows (and rows whose job was lost, e.g. Redis flushed) and enqueues
 * them again. Job ids are deterministic, so a re-enqueue never creates a duplicate job.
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
    const { count, jobs } = await this.uow.run(async (tx) => {
      const events = await tx.outbox.claimUnpublished(this.options.batchSize);
      if (events.length === 0) return { count: 0, jobs: [] as DeliveryJob[] };
      const endpoints = await tx.webhooks.activeEndpoints();
      const pairs = events.flatMap((e) =>
        endpoints.map((endpoint) => ({ outboxId: e.id, endpointId: endpoint.id })),
      );
      const deliveries = await tx.webhooks.createDeliveries(pairs);
      await tx.outbox.markPublished(events.map((e) => e.id));
      return {
        count: events.length,
        jobs: deliveries.map((d) => ({
          deliveryId: d.id,
          attempt: d.attempts + 1,
          replays: d.replays,
        })),
      };
    });
    for (const job of jobs) await this.queue.enqueue(job);
    return count;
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
