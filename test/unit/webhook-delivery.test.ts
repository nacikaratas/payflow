import {
  DeliveryContext,
  DeliveryJob,
  QueueCounts,
  Tx,
  UnitOfWork,
  WebhookQueue,
  WebhookSender,
} from '../../src/application/ports';
import { WebhookDeliveryService } from '../../src/application/webhook-delivery';
import { verifySignature } from '../../src/domain/webhook';

const NOW = new Date('2026-12-05T10:00:00Z');

function setup(sendResults: (number | Error)[], maxAttempts = 3) {
  const ctx: DeliveryContext = {
    delivery: {
      id: 7,
      outboxId: 3,
      endpointId: 'e1',
      endpointUrl: 'http://x/hook',
      eventType: 'payment.captured',
      status: 'pending',
      attempts: 0,
      replays: 0,
      lastStatus: null,
      lastError: null,
      nextAttemptAt: null,
      deliveredAt: null,
      createdAt: NOW,
    },
    endpoint: {
      id: 'e1',
      url: 'http://x/hook',
      secret: 'whsec_test_secret_123',
      active: true,
      createdAt: NOW,
    },
    event: {
      id: 3,
      aggregateId: 'p1',
      type: 'payment.captured',
      payload: { payment: { id: 'p1' } },
      createdAt: NOW,
    },
  };
  const records: { status: string; attempts: number; error: string | null }[] = [];
  const uow: UnitOfWork = {
    run: (work) =>
      work({
        webhooks: {
          context: async () => ctx,
          recordAttempt: async (
            _id: number,
            r: { status: string; attempts: number; error: string | null },
          ) => {
            records.push(r);
            ctx.delivery.status = r.status as 'pending';
          },
          requeueDead: async () =>
            ctx.delivery.status === 'dead' ? { ...ctx.delivery, replays: 1 } : null,
        },
      } as unknown as Tx),
  };
  const enqueued: { job: DeliveryJob; delay?: number }[] = [];
  const dead: DeliveryJob[] = [];
  const queue: WebhookQueue = {
    enqueue: async (job, delay) => void enqueued.push({ job, delay }),
    deadLetter: async (job) => void dead.push(job),
    counts: async (): Promise<QueueCounts> => ({
      waiting: 0,
      active: 0,
      delayed: 0,
      deadLetter: 0,
    }),
  };
  const sent: { headers: Record<string, string>; body: string }[] = [];
  const results = [...sendResults];
  const sender: WebhookSender = {
    post: async (req) => {
      sent.push({ headers: req.headers, body: req.body });
      const next = results.shift() ?? 200;
      if (next instanceof Error) throw next;
      return { status: next };
    },
  };
  const service = new WebhookDeliveryService(
    uow,
    queue,
    sender,
    { maxAttempts, timeoutMs: 100, backoff: { baseMs: 1000, capMs: 8000, jitterRatio: 0 } },
    () => NOW,
    () => 0,
  );
  return { service, ctx, records, enqueued, dead, sent };
}

const job = (attempt = 1): DeliveryJob => ({ deliveryId: 7, attempt, replays: 0 });

describe('WebhookDeliveryService', () => {
  it('signs the exact body it sends and marks a 2xx as delivered', async () => {
    const t = setup([200]);
    expect(await t.service.process(job())).toBe('delivered');
    const sent = t.sent[0];
    expect(sent?.headers['x-payflow-event-id']).toBe('evt_3');
    expect(
      verifySignature(
        'whsec_test_secret_123',
        sent?.body ?? '',
        sent?.headers['x-payflow-signature'] ?? '',
        NOW.getTime() / 1000,
      ),
    ).toBe(true);
    expect(t.records.at(-1)?.status).toBe('delivered');
  });

  it('re-enqueues with exponential backoff after a failure', async () => {
    const t = setup([500, 502]);
    expect(await t.service.process(job(1))).toBe('retry');
    expect(t.enqueued[0]).toMatchObject({ job: { attempt: 2 }, delay: 1000 });
    expect(await t.service.process(job(2))).toBe('retry');
    expect(t.enqueued[1]).toMatchObject({ job: { attempt: 3 }, delay: 2000 });
  });

  it('treats network errors like failures', async () => {
    const t = setup([new Error('ECONNREFUSED')]);
    expect(await t.service.process(job())).toBe('retry');
    expect(t.records[0]?.error).toBe('ECONNREFUSED');
  });

  it('moves to the dead-letter queue after the last attempt', async () => {
    const t = setup([500], 3);
    expect(await t.service.process(job(3))).toBe('dead');
    expect(t.dead).toHaveLength(1);
    expect(t.enqueued).toHaveLength(0);
    expect(t.ctx.delivery.status).toBe('dead');
  });

  it('skips duplicates: a delivery that is no longer pending is not sent again', async () => {
    const t = setup([200]);
    await t.service.process(job());
    expect(await t.service.process(job())).toBe('skipped');
    expect(t.sent).toHaveLength(1);
  });

  it('skips jobs from before a replay', async () => {
    const t = setup([200]);
    t.ctx.delivery.replays = 1;
    expect(await t.service.process(job())).toBe('skipped');
  });

  it('replays only dead deliveries', async () => {
    const t = setup([500], 1);
    await expect(t.service.replay(7)).rejects.toMatchObject({ code: 'CONFLICT' });
    await t.service.process(job(1));
    await t.service.replay(7);
    expect(t.enqueued.at(-1)?.job).toEqual({ deliveryId: 7, attempt: 1, replays: 1 });
  });
});
