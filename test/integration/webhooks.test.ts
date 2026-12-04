import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { verifySignature } from '../../src/domain/webhook';
import { Receiver, startReceiver, startTestEnv, TestEnv, waitFor } from '../support/env';

let env: TestEnv;
let receiver: Receiver;
let secret: string;
const http = () => request(env.app.getHttpServer());
const key = () => `key-${randomUUID()}`;

beforeAll(async () => {
  env = await startTestEnv({}, { relay: true, worker: true });
  receiver = await startReceiver();
  const res = await http().post('/webhook-endpoints').send({ url: receiver.url });
  expect(res.status).toBe(201);
  secret = res.body.secret;
});
afterAll(async () => {
  await receiver.close();
  await env.stop();
});
beforeEach(() => {
  receiver.received.length = 0;
  receiver.script.length = 0;
  receiver.fallback = 200;
});

const deliveries = async (status?: string) =>
  (
    await http()
      .get('/webhook-deliveries')
      .query(status ? { status } : {})
  ).body as {
    id: number;
    status: string;
    attempts: number;
    eventType: string;
  }[];

async function createPayment(): Promise<string> {
  const res = await http()
    .post('/payments')
    .set('Idempotency-Key', key())
    .send({ amount: 1_000, currency: 'TRY', cardToken: 'tok_ok' });
  return res.body.id as string;
}

describe('webhook delivery (outbox -> BullMQ -> HTTP)', () => {
  it('delivers each event once, signed, to the registered endpoint (order is NOT guaranteed; payload carries `version`)', async () => {
    const id = await createPayment();
    await http().post(`/payments/${id}/authorize`).set('Idempotency-Key', key()).send();
    await http().post(`/payments/${id}/capture`).set('Idempotency-Key', key()).send({});
    await waitFor(() => receiver.received.length >= 3);

    const types = receiver.received.map((r) => (JSON.parse(r.body) as { type: string }).type);
    expect([...types].sort()).toEqual([
      'payment.authorized',
      'payment.captured',
      'payment.created',
    ]);
    const versions = receiver.received
      .map(
        (r) =>
          (JSON.parse(r.body) as { data: { payment: { version: number } } }).data.payment.version,
      )
      .sort();
    expect(versions).toEqual([1, 2, 3]); // receivers re-order by aggregate version, not by arrival
    for (const r of receiver.received) {
      expect(
        verifySignature(
          secret,
          r.body,
          String(r.headers['x-payflow-signature']),
          Date.now() / 1000,
        ),
      ).toBe(true);
      expect(String(r.headers['x-payflow-event-id'])).toMatch(/^evt_\d+$/);
    }
    expect(receiver.received.some((r) => r.body.includes('tok_ok'))).toBe(false); // card token never leaves
    await waitFor(async () => (await deliveries('delivered')).length >= 3);
  });

  it('retries with backoff until the endpoint recovers (attempt counter increments)', async () => {
    receiver.script = [500, 503, 200];
    await createPayment();
    await waitFor(() => receiver.received.length >= 3);
    expect(receiver.received.map((r) => r.headers['x-payflow-delivery-attempt'])).toEqual([
      '1',
      '2',
      '3',
    ]);
    const same = new Set(receiver.received.map((r) => r.headers['x-payflow-event-id']));
    expect(same.size).toBe(1); // same event id on every attempt: receivers can de-duplicate
    const row = await waitFor(async () =>
      (await deliveries('delivered')).find((d) => d.attempts === 3),
    );
    expect(row.status).toBe('delivered');
  });

  it('dead-letters after the attempt budget, then an operator replay succeeds', async () => {
    receiver.fallback = 500;
    await createPayment();
    const dead = await waitFor(async () => (await deliveries('dead'))[0]);
    expect(dead.attempts).toBe(env.config.WEBHOOK_MAX_ATTEMPTS);
    expect(receiver.received).toHaveLength(env.config.WEBHOOK_MAX_ATTEMPTS);
    expect((await http().get('/stats')).body.queue.deadLetter).toBeGreaterThanOrEqual(1);

    receiver.fallback = 200;
    receiver.received.length = 0;
    const replay = await http().post(`/webhook-deliveries/${dead.id}/retry`);
    expect(replay.status).toBe(202);
    await waitFor(() => receiver.received.length === 1);
    await waitFor(async () => !(await deliveries('dead')).some((d) => d.id === dead.id));
    expect((await http().post(`/webhook-deliveries/${dead.id}/retry`)).status).toBe(409); // no longer dead
  });

  it('burst: 60 payments at once -> every event is delivered (regression: job picked up before commit)', async () => {
    const before = (await deliveries('delivered')).length;
    await Promise.all(Array.from({ length: 60 }, () => createPayment()));
    await waitFor(() => receiver.received.length >= 60, 30_000);
    await waitFor(async () => {
      const s = (await http().get('/stats')).body;
      return s.outbox.pending === 0 && s.queue.waiting === 0 && s.queue.active === 0;
    });
    const rows = await http().get('/webhook-deliveries').query({ limit: 500 });
    const pending = (rows.body as { status: string }[]).filter((d) => d.status === 'pending');
    expect(pending).toHaveLength(0);
    expect((await deliveries('delivered')).length).toBeGreaterThanOrEqual(before);
  });

  it('endpoint listing never leaks signing secrets', async () => {
    const list = (await http().get('/webhook-endpoints')).body as Record<string, unknown>[];
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((e) => !('secret' in e))).toBe(true);
  });

  it('exposes pipeline health: outbox drains to zero', async () => {
    const stats = await waitFor(async () => {
      const s = (await http().get('/stats')).body;
      return s.outbox.pending === 0 ? s : null;
    });
    expect(stats.deliveries.delivered).toBeGreaterThan(0);
  });
});
