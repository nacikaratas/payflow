import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { startTestEnv, TestEnv } from '../support/env';

let env: TestEnv;
const http = () => request(env.app.getHttpServer());
const key = () => `key-${randomUUID()}`;

async function newPayment(overrides: Record<string, unknown> = {}) {
  const res = await http()
    .post('/payments')
    .set('Idempotency-Key', key())
    .send({ amount: 10_000, currency: 'TRY', cardToken: 'tok_ok', ...overrides });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}
const act = (id: string, action: string, body: object = {}, k = key()) =>
  http().post(`/payments/${id}/${action}`).set('Idempotency-Key', k).send(body);

beforeAll(async () => {
  env = await startTestEnv();
});
afterAll(async () => env.stop());
beforeEach(() => {
  env.iyzisim.setMode('up');
  env.stripesim.setMode('up');
});

describe('payment lifecycle', () => {
  it('created -> authorized -> captured -> refunded, with a timeline of outbox events', async () => {
    const { id } = await newPayment();
    expect((await act(id, 'authorize')).body).toMatchObject({
      status: 'authorized',
      psp: 'iyzisim',
    });
    expect((await act(id, 'capture')).body).toMatchObject({
      status: 'captured',
      capturedAmount: 10_000,
    });
    expect((await act(id, 'refund')).body).toMatchObject({
      status: 'refunded',
      refundedAmount: 10_000,
    });

    const detail = (await http().get(`/payments/${id}`)).body;
    expect(detail.events.map((e: { type: string }) => e.type)).toEqual([
      'payment.created',
      'payment.authorized',
      'payment.captured',
      'payment.refunded',
    ]);
    expect(detail.attempts.map((a: { operation: string }) => a.operation)).toEqual([
      'authorize',
      'capture',
      'refund',
    ]);
  });

  it('a decline moves the payment to failed (terminal) with the PSP reason', async () => {
    const { id } = await newPayment({ cardToken: 'tok_declined' });
    const res = await act(id, 'authorize');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'failed', failureCode: 'insufficient_funds' });
    expect((await act(id, 'authorize')).status).toBe(409);
  });

  it('does not fail over on a decline: the second PSP is never asked', async () => {
    const before = env.stripesim.calls.length;
    const { id } = await newPayment({ cardToken: 'tok_expired' });
    await act(id, 'authorize');
    expect(env.stripesim.calls.length).toBe(before);
  });

  it('supports partial capture and multiple partial refunds', async () => {
    const { id } = await newPayment();
    await act(id, 'authorize');
    expect((await act(id, 'capture', { amount: 8_000 })).body.capturedAmount).toBe(8_000);
    expect((await act(id, 'refund', { amount: 3_000 })).body).toMatchObject({
      status: 'captured',
      refundedAmount: 3_000,
    });
    expect((await act(id, 'refund', { amount: 5_000 })).body.status).toBe('refunded');
  });

  it('rejects illegal transitions (409) and over-refunds (400)', async () => {
    const { id } = await newPayment();
    expect((await act(id, 'capture')).body.error.code).toBe('INVALID_TRANSITION');
    await act(id, 'authorize');
    await act(id, 'capture');
    const over = await act(id, 'refund', { amount: 10_001 });
    expect(over.status).toBe(400);
    expect(over.body.error.code).toBe('VALIDATION');
  });

  it('validates input and returns 404 for unknown payments', async () => {
    const bad = await http().post('/payments').set('Idempotency-Key', key()).send({ amount: -1 });
    expect(bad.status).toBe(400);
    expect((await http().get(`/payments/${randomUUID()}`)).status).toBe(404);
  });
});

describe('idempotency', () => {
  it('replays the original response for the same key + body, creating only one payment', async () => {
    const k = key();
    const body = { amount: 4_200, currency: 'EUR', cardToken: 'tok_ok' };
    const first = await http().post('/payments').set('Idempotency-Key', k).send(body);
    const second = await http().post('/payments').set('Idempotency-Key', k).send(body);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body.id).toBe(first.body.id);
    const { rows } = await env.db
      .selectFrom('payments')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('id', '=', first.body.id)
      .execute()
      .then((r) => ({ rows: r }));
    expect(Number(rows[0]?.n)).toBe(1);
  });

  it('rejects the same key with a different body (422)', async () => {
    const k = key();
    await http()
      .post('/payments')
      .set('Idempotency-Key', k)
      .send({ amount: 1, currency: 'TRY', cardToken: 't' });
    const res = await http()
      .post('/payments')
      .set('Idempotency-Key', k)
      .send({ amount: 2, currency: 'TRY', cardToken: 't' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('requires the header', async () => {
    const res = await http().post('/payments').send({ amount: 1, currency: 'TRY', cardToken: 't' });
    expect(res.status).toBe(400);
  });

  it('a retried capture with the same key does not touch the PSP again', async () => {
    const { id } = await newPayment();
    await act(id, 'authorize');
    const k = key();
    await act(id, 'capture', {}, k);
    const calls = env.iyzisim.calls.length;
    const replay = await act(id, 'capture', {}, k);
    expect(replay.status).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(env.iyzisim.calls.length).toBe(calls);
  });
});

describe('PSP routing and failover', () => {
  it('routes TRY to iyzisim and other currencies to stripesim', async () => {
    const tl = await newPayment({ currency: 'TRY' });
    const eur = await newPayment({ currency: 'EUR' });
    expect((await act(tl.id, 'authorize')).body.psp).toBe('iyzisim');
    expect((await act(eur.id, 'authorize')).body.psp).toBe('stripesim');
  });

  it('fails over to the next PSP on a technical error and records the trail', async () => {
    env.iyzisim.setMode('down');
    const { id } = await newPayment({ currency: 'TRY' });
    const res = await act(id, 'authorize');
    expect(res.body).toMatchObject({ status: 'authorized', psp: 'stripesim' });
    const detail = (await http().get(`/payments/${id}`)).body;
    expect(
      detail.attempts.map((a: { psp: string; outcome: string }) => `${a.psp}:${a.outcome}`),
    ).toEqual(['iyzisim:unavailable', 'stripesim:approved']);
  });

  it('keeps capture/refund sticky to the authorizing PSP (no failover) and is safely retryable', async () => {
    const { id } = await newPayment({ currency: 'EUR' });
    await act(id, 'authorize'); // stripesim
    env.stripesim.setMode('down');
    const failed = await act(id, 'capture');
    expect(failed.status).toBe(503);
    expect(failed.headers['retry-after']).toBeDefined();
    env.stripesim.setMode('up');
    const retried = await act(id, 'capture');
    expect(retried.body.status).toBe('captured');
  });

  it('when every PSP is down the payment stays `created` and no event is emitted', async () => {
    env.iyzisim.setMode('down');
    env.stripesim.setMode('down');
    const { id } = await newPayment();
    const res = await act(id, 'authorize');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('PSP_UNAVAILABLE');
    const detail = (await http().get(`/payments/${id}`)).body;
    expect(detail.status).toBe('created');
    expect(detail.events.map((e: { type: string }) => e.type)).toEqual(['payment.created']);
    env.iyzisim.setMode('up');
    expect((await act(id, 'authorize')).body.status).toBe('authorized');
  });

  it('treats a slow PSP as unavailable (timeout) and fails over', async () => {
    env.iyzisim.setMode('slow');
    const { id } = await newPayment({ currency: 'TRY' });
    const res = await act(id, 'authorize');
    expect(res.body.psp).toBe('stripesim');
  });

  it('opens the circuit after repeated failures, skips the PSP, then probes it again after the cooldown', async () => {
    env.iyzisim.setMode('down');
    for (let i = 0; i < 3; i++) {
      const { id } = await newPayment({ currency: 'TRY' });
      await act(id, 'authorize');
    }
    const health = (await http().get('/psps')).body as { name: string; breaker: string }[];
    expect(health.find((h) => h.name === 'iyzisim')?.breaker).toBe('open');

    const callsBefore = env.iyzisim.calls.length;
    const { id } = await newPayment({ currency: 'TRY' });
    await act(id, 'authorize');
    expect(env.iyzisim.calls.length).toBe(callsBefore); // skipped, not even called
    const attempts = (await http().get(`/payments/${id}`)).body.attempts;
    expect(attempts[0].outcome).toBe('skipped_breaker_open');

    env.iyzisim.setMode('up');
    await new Promise((r) => setTimeout(r, env.config.BREAKER_COOLDOWN_MS + 50));
    const probe = await newPayment({ currency: 'TRY' });
    expect((await act(probe.id, 'authorize')).body.psp).toBe('iyzisim');
    const after = (await http().get('/psps')).body as { name: string; breaker: string }[];
    expect(after.find((h) => h.name === 'iyzisim')?.breaker).toBe('closed');
  });
});

describe('database invariants (defence in depth)', () => {
  it('refuses a refund above the captured amount even if the application is bypassed', async () => {
    const { id } = await newPayment();
    await act(id, 'authorize');
    await act(id, 'capture');
    await expect(
      env.db
        .updateTable('payments')
        .set({ refunded_amount: 99_999 })
        .where('id', '=', id)
        .execute(),
    ).rejects.toMatchObject({ constraint: 'payments_refund_within_capture' });
  });
});
