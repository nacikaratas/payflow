import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { startTestEnv, TestEnv } from '../support/env';

let env: TestEnv;
const http = () => request(env.app.getHttpServer());
const key = () => `key-${randomUUID()}`;

async function authorizedPayment(amount = 10_000): Promise<string> {
  const created = await http()
    .post('/payments')
    .set('Idempotency-Key', key())
    .send({ amount, currency: 'TRY', cardToken: 'tok_ok' });
  await http().post(`/payments/${created.body.id}/authorize`).set('Idempotency-Key', key()).send();
  return created.body.id as string;
}

beforeAll(async () => {
  env = await startTestEnv();
});
afterAll(async () => env.stop());

describe('concurrency: one payment, many simultaneous requests', () => {
  it('20 parallel captures (distinct keys) -> exactly one wins, the PSP is charged once', async () => {
    const id = await authorizedPayment();
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        http().post(`/payments/${id}/capture`).set('Idempotency-Key', key()).send({}),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(19);
    expect(
      env.iyzisim.calls.filter((c) => c.idempotencyKey.startsWith(`${id}:capture`)),
    ).toHaveLength(1);
    const events = (await http().get(`/payments/${id}`)).body.events as { type: string }[];
    expect(events.filter((e) => e.type === 'payment.captured')).toHaveLength(1);
  });

  it('20 parallel requests with the SAME key -> one execution; the rest replay or are told "in progress"', async () => {
    const created = await http()
      .post('/payments')
      .set('Idempotency-Key', key())
      .send({ amount: 5_000, currency: 'TRY', cardToken: 'tok_ok' });
    const id = created.body.id as string;
    const k = key();
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        http().post(`/payments/${id}/authorize`).set('Idempotency-Key', k).send(),
      ),
    );
    const ok = results.filter((r) => r.status === 200);
    const busy = results.filter((r) => r.status === 409);
    expect(ok.length + busy.length).toBe(20);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of busy) expect(r.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(new Set(ok.map((r) => r.body.pspReference ?? r.body.status)).size).toBe(1);
    expect(env.iyzisim.calls.filter((c) => c.idempotencyKey === `${id}:authorize`)).toHaveLength(1);
  });

  it('parallel partial refunds can never exceed the captured amount', async () => {
    const id = await authorizedPayment(10_000);
    await http().post(`/payments/${id}/capture`).set('Idempotency-Key', key()).send({});
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        http().post(`/payments/${id}/refund`).set('Idempotency-Key', key()).send({ amount: 3_000 }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(3); // 3 x 3000 <= 10000 < 4 x 3000
    expect(results.filter((r) => r.status === 400)).toHaveLength(7);
    const payment = (await http().get(`/payments/${id}`)).body;
    expect(payment.refundedAmount).toBe(9_000);
    expect(payment.status).toBe('captured');
  });

  it('many independent payments proceed in parallel without interference', async () => {
    const ids = await Promise.all(Array.from({ length: 30 }, () => authorizedPayment(1_000)));
    const captured = await Promise.all(
      ids.map((id) =>
        http().post(`/payments/${id}/capture`).set('Idempotency-Key', key()).send({}),
      ),
    );
    expect(captured.every((r) => r.status === 200 && r.body.status === 'captured')).toBe(true);
  });
});
