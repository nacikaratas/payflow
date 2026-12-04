import { DomainError } from '../../src/domain/errors';
import {
  authorize,
  canTransition,
  capture,
  fail,
  newPayment,
  PAYMENT_STATUSES,
  refund,
  refundableAmount,
} from '../../src/domain/payment';

const NOW = new Date('2026-12-05T09:00:00Z');
const created = () =>
  newPayment({ id: 'p1', amount: 10_000, currency: 'try', cardToken: 'tok_ok' }, NOW).payment;
const authorized = () => authorize(created(), { psp: 'iyzisim', reference: 'iz_1' }, NOW).payment;
const captured = () => capture(authorized(), undefined, NOW).payment;

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof DomainError ? e.code : 'OTHER';
  }
  return undefined;
}

describe('payment state machine', () => {
  it('creates a payment in `created` with an upper-cased currency and version 1', () => {
    const t = newPayment({ id: 'p', amount: 5, currency: 'usd', cardToken: 't' }, NOW);
    expect(t.event).toBe('payment.created');
    expect(t.payment).toMatchObject({ status: 'created', currency: 'USD', version: 1 });
  });

  it.each([0, -5, 1.5, Number.NaN])('rejects amount %p', (amount) => {
    expect(
      codeOf(() => newPayment({ id: 'p', amount, currency: 'TRY', cardToken: 't' }, NOW)),
    ).toBe('VALIDATION');
  });

  it('walks created -> authorized -> captured -> refunded, bumping the version each time', () => {
    const a = authorize(created(), { psp: 'iyzisim', reference: 'iz_1' }, NOW);
    expect(a.event).toBe('payment.authorized');
    const c = capture(a.payment, undefined, NOW);
    expect(c.payment).toMatchObject({ status: 'captured', capturedAmount: 10_000, version: 3 });
    const r = refund(c.payment, undefined, NOW);
    expect(r.event).toBe('payment.refunded');
    expect(r.payment).toMatchObject({ status: 'refunded', refundedAmount: 10_000, version: 4 });
  });

  it('supports partial capture and partial refunds that stay `captured` until fully refunded', () => {
    const c = capture(authorized(), 8_000, NOW).payment;
    expect(c.capturedAmount).toBe(8_000);
    const r1 = refund(c, 3_000, NOW).payment;
    expect(r1).toMatchObject({ status: 'captured', refundedAmount: 3_000 });
    expect(refundableAmount(r1)).toBe(5_000);
    const r2 = refund(r1, 5_000, NOW).payment;
    expect(r2.status).toBe('refunded');
  });

  it('rejects over-capture and over-refund', () => {
    expect(codeOf(() => capture(authorized(), 10_001, NOW))).toBe('VALIDATION');
    expect(codeOf(() => refund(captured(), 10_001, NOW))).toBe('VALIDATION');
  });

  it('rejects every illegal transition with INVALID_TRANSITION', () => {
    expect(codeOf(() => capture(created(), undefined, NOW))).toBe('INVALID_TRANSITION');
    expect(codeOf(() => authorize(authorized(), { psp: 'x', reference: 'y' }, NOW))).toBe(
      'INVALID_TRANSITION',
    );
    expect(codeOf(() => capture(captured(), undefined, NOW))).toBe('INVALID_TRANSITION');
    expect(codeOf(() => refund(authorized(), undefined, NOW))).toBe('INVALID_TRANSITION');
    const failed = fail(created(), { code: 'declined', message: 'no' }, NOW).payment;
    expect(codeOf(() => authorize(failed, { psp: 'x', reference: 'y' }, NOW))).toBe(
      'INVALID_TRANSITION',
    );
    expect(codeOf(() => fail(captured(), { code: 'x', message: 'y' }, NOW))).toBe(
      'INVALID_TRANSITION',
    );
  });

  it('records the failure reason and keeps the PSP that declined', () => {
    const f = fail(created(), { code: 'insufficient_funds', message: 'no', psp: 'stripesim' }, NOW);
    expect(f.payment).toMatchObject({
      status: 'failed',
      failureCode: 'insufficient_funds',
      psp: 'stripesim',
    });
  });

  it('terminal states have no outgoing transitions', () => {
    for (const to of PAYMENT_STATUSES) {
      expect(canTransition('refunded', to)).toBe(false);
      expect(canTransition('failed', to)).toBe(false);
    }
  });
});
