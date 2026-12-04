import { Job, Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { DeliveryJob, QueueCounts, WebhookQueue } from '../../application/ports';

const DELIVERY_QUEUE = 'webhook-deliveries';
const DEAD_LETTER_QUEUE = 'webhook-dead-letter';
const COMPLETED_RETENTION_SECONDS = 3600;

/** Deterministic id => BullMQ ignores a second `add` with the same id: enqueueing is idempotent. */
export function jobId(job: DeliveryJob): string {
  return `d${job.deliveryId}-r${job.replays}-a${job.attempt}`;
}

export class BullMqWebhookQueue implements WebhookQueue {
  private readonly connection: IORedis;
  private readonly queue: Queue<DeliveryJob>;
  private readonly dlq: Queue<DeliveryJob & { reason: string }>;
  private worker: Worker<DeliveryJob> | null = null;
  private workerConnection: IORedis | null = null;

  constructor(
    private readonly redisUrl: string,
    private readonly prefix: string,
  ) {
    // BullMQ requires maxRetriesPerRequest = null on the connection used by blocking workers.
    this.connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
    this.queue = new Queue(DELIVERY_QUEUE, { connection: this.connection, prefix });
    this.dlq = new Queue(DEAD_LETTER_QUEUE, { connection: this.connection, prefix });
  }

  async enqueue(job: DeliveryJob, delayMs = 0): Promise<void> {
    await this.queue.add('deliver', job, {
      jobId: jobId(job),
      delay: delayMs,
      removeOnComplete: { age: COMPLETED_RETENTION_SECONDS },
      removeOnFail: { age: COMPLETED_RETENTION_SECONDS },
    });
  }

  async deadLetter(job: DeliveryJob, reason: string): Promise<void> {
    await this.dlq.add(
      'dead',
      { ...job, reason },
      { jobId: `dead-${jobId(job)}`, removeOnComplete: false },
    );
  }

  async counts(): Promise<QueueCounts> {
    const c = await this.queue.getJobCounts('waiting', 'active', 'delayed');
    const dead = await this.dlq.getJobCounts('waiting');
    return {
      waiting: c.waiting ?? 0,
      active: c.active ?? 0,
      delayed: c.delayed ?? 0,
      deadLetter: dead.waiting ?? 0,
    };
  }

  startWorker(handler: (job: DeliveryJob) => Promise<unknown>, concurrency: number): void {
    if (this.worker) return;
    // A dedicated connection: the worker blocks on BRPOPLPUSH-style commands.
    this.workerConnection = new IORedis(this.redisUrl, { maxRetriesPerRequest: null });
    this.worker = new Worker<DeliveryJob>(
      DELIVERY_QUEUE,
      (job: Job<DeliveryJob>) => handler(job.data),
      {
        connection: this.workerConnection,
        prefix: this.prefix,
        concurrency,
      },
    );
    this.worker.on('error', () => undefined);
  }

  async close(): Promise<void> {
    await this.worker?.close();
    this.workerConnection?.disconnect();
    await this.queue.close();
    await this.dlq.close();
    this.connection.disconnect();
  }
}
