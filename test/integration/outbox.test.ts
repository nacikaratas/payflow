import { sql } from 'kysely';
import { DeliveryJob, QueueCounts, WebhookQueue } from '../../src/application/ports';
import { OutboxRelay } from '../../src/application/outbox-relay';
import { KyselyUnitOfWork } from '../../src/infrastructure/db/unit-of-work';
import { startTestEnv, TestEnv } from '../support/env';

class RecordingQueue implements WebhookQueue {
  jobs: DeliveryJob[] = [];
  failNext = false;
  async enqueue(job: DeliveryJob): Promise<void> {
    await new Promise((r) => setTimeout(r, 2)); // widen the race window between claim and commit
    if (this.failNext) throw new Error('redis is down');
    this.jobs.push(job);
  }
  async deadLetter(): Promise<void> {}
  async counts(): Promise<QueueCounts> {
    return { waiting: 0, active: 0, delayed: 0, deadLetter: 0 };
  }
}

let env: TestEnv;
const EVENTS = 300;

beforeAll(async () => {
  env = await startTestEnv();
});
afterAll(async () => env.stop());

async function seed(): Promise<void> {
  await sql`TRUNCATE webhook_deliveries, outbox, webhook_endpoints RESTART IDENTITY CASCADE`.execute(
    env.db,
  );
  await sql`INSERT INTO webhook_endpoints (id, url, secret) VALUES (gen_random_uuid(), 'http://a/hook', 's1'), (gen_random_uuid(), 'http://b/hook', 's2')`.execute(
    env.db,
  );
  await sql`INSERT INTO outbox (aggregate_id, type, payload)
            SELECT gen_random_uuid(), 'payment.created', '{}'::jsonb FROM generate_series(1, ${EVENTS})`.execute(
    env.db,
  );
}

const relayWith = (queue: WebhookQueue, batchSize = 25) =>
  new OutboxRelay(new KyselyUnitOfWork(env.db), queue, {
    batchSize,
    pollIntervalMs: 10,
    stalledAfterMs: 0,
  });

describe('transactional outbox relay', () => {
  it('FOR UPDATE SKIP LOCKED: 6 concurrent relays publish every event exactly once', async () => {
    await seed();
    const queue = new RecordingQueue();
    const drain = async (): Promise<number> => {
      const relay = relayWith(queue);
      let total = 0;
      for (;;) {
        const n = await relay.relayOnce();
        if (n === 0) return total;
        total += n;
      }
    };
    const perRelay = await Promise.all(Array.from({ length: 6 }, drain));

    expect(perRelay.reduce((a, b) => a + b, 0)).toBe(EVENTS); // nothing claimed twice, nothing lost
    expect(perRelay.filter((n) => n > 0).length).toBeGreaterThan(1); // the work really was shared
    expect(queue.jobs).toHaveLength(EVENTS * 2); // 2 endpoints
    expect(new Set(queue.jobs.map((j) => j.deliveryId)).size).toBe(EVENTS * 2);
    const { rows } = await sql<{
      n: string;
    }>`SELECT count(*) n FROM outbox WHERE published_at IS NULL`.execute(env.db);
    expect(Number(rows[0]?.n)).toBe(0);
  });

  it('enqueues only AFTER commit: when the queue is down, deliveries are durable and the sweeper recovers them', async () => {
    await seed();
    const queue = new RecordingQueue();
    queue.failNext = true;
    await expect(relayWith(queue).relayOnce()).rejects.toThrow('redis is down');
    const { rows } = await sql<{ pub: string; del: string }>`
      SELECT (SELECT count(*) FROM outbox WHERE published_at IS NOT NULL) pub,
             (SELECT count(*) FROM webhook_deliveries WHERE status = 'pending') del`.execute(
      env.db,
    );
    expect(Number(rows[0]?.pub)).toBe(25); // the batch committed...
    expect(Number(rows[0]?.del)).toBe(50); // ...with durable pending deliveries but no jobs
    expect(queue.jobs).toHaveLength(0);

    queue.failNext = false; // Redis is back: the sweeper hands the orphaned deliveries to the queue
    await new Promise((r) => setTimeout(r, 20));
    expect(await relayWith(queue, 500).requeueStalled()).toBe(50);
    expect(queue.jobs).toHaveLength(50);
  });

  it('is idempotent on re-processing: UNIQUE(outbox_id, endpoint_id) prevents duplicate deliveries', async () => {
    await seed();
    const queue = new RecordingQueue();
    await relayWith(queue, 10).relayOnce();
    // simulate "crash after enqueue, before commit": the same events become unpublished again
    await sql`UPDATE outbox SET published_at = NULL`.execute(env.db);
    await relayWith(queue, 10).relayOnce();
    const { rows } = await sql<{
      n: string;
    }>`SELECT count(*) n FROM webhook_deliveries WHERE outbox_id <= 10`.execute(env.db);
    expect(Number(rows[0]?.n)).toBe(20); // still 10 events x 2 endpoints
  });

  it('re-enqueues stalled deliveries (job lost, e.g. Redis flushed)', async () => {
    await seed();
    const queue = new RecordingQueue();
    await relayWith(queue, 5).relayOnce();
    queue.jobs = []; // Redis lost the jobs
    await new Promise((r) => setTimeout(r, 20));
    const requeued = await relayWith(queue, 100).requeueStalled();
    expect(requeued).toBe(10);
    expect(queue.jobs).toHaveLength(10);
  });
});
