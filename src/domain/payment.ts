import { DomainError } from './errors';

export const PAYMENT_STATUSES = [
  'created',
  'authorized',
  'captured',
  'refunded',
  'failed',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export type PaymentEventType =
  | 'payment.created'
  | 'payment.authorized'
  | 'payment.captured'
  | 'payment.refunded'
  | 'payment.failed';

/** Amounts are integers in minor units (kuruş, cents): no floating point anywhere near money. */
export interface Payment {
  id: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  cardToken: string;
  orderRef: string | null;
  psp: string | null;
  pspReference: string | null;
  capturedAmount: number;
  refundedAmount: number;
  failureCode: string | null;
  failureMessage: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Legal transitions. Anything else is a bug in the caller or a replayed request. */
const TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  created: ['authorized', 'failed'],
  authorized: ['captured', 'failed'],
  captured: ['captured', 'refunded'], // 'captured' -> 'captured' = partial refund keeps it captured
  refunded: [],
  failed: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface Transition {
  payment: Payment;
  event: PaymentEventType;
}

function invalid(p: Payment, action: string): DomainError {
  return new DomainError('INVALID_TRANSITION', `Cannot ${action} a payment that is ${p.status}`, {
    paymentId: p.id,
    status: p.status,
    action,
  });
}

function assertPositiveInteger(amount: number, label: string): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new DomainError('VALIDATION', `${label} must be a positive integer in minor units`);
  }
}

export function newPayment(
  input: { id: string; amount: number; currency: string; cardToken: string; orderRef?: string },
  now: Date,
): Transition {
  assertPositiveInteger(input.amount, 'amount');
  return {
    event: 'payment.created',
    payment: {
      id: input.id,
      amount: input.amount,
      currency: input.currency.toUpperCase(),
      status: 'created',
      cardToken: input.cardToken,
      orderRef: input.orderRef ?? null,
      psp: null,
      pspReference: null,
      capturedAmount: 0,
      refundedAmount: 0,
      failureCode: null,
      failureMessage: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    },
  };
}

function next(p: Payment, patch: Partial<Payment>, now: Date): Payment {
  return { ...p, ...patch, version: p.version + 1, updatedAt: now };
}

export function authorize(
  p: Payment,
  result: { psp: string; reference: string },
  now: Date,
): Transition {
  if (p.status !== 'created') throw invalid(p, 'authorize');
  return {
    event: 'payment.authorized',
    payment: next(
      p,
      { status: 'authorized', psp: result.psp, pspReference: result.reference },
      now,
    ),
  };
}

export function fail(
  p: Payment,
  failure: { code: string; message: string; psp?: string | null },
  now: Date,
): Transition {
  if (!canTransition(p.status, 'failed')) throw invalid(p, 'fail');
  return {
    event: 'payment.failed',
    payment: next(
      p,
      {
        status: 'failed',
        psp: failure.psp ?? p.psp,
        failureCode: failure.code,
        failureMessage: failure.message,
      },
      now,
    ),
  };
}

/** Capture defaults to the full authorized amount; a smaller amount is a partial capture. */
export function capture(p: Payment, amount: number | undefined, now: Date): Transition {
  if (p.status !== 'authorized') throw invalid(p, 'capture');
  const toCapture = amount ?? p.amount;
  assertPositiveInteger(toCapture, 'capture amount');
  if (toCapture > p.amount) {
    throw new DomainError('VALIDATION', 'Capture amount exceeds the authorized amount', {
      authorized: p.amount,
      requested: toCapture,
    });
  }
  return {
    event: 'payment.captured',
    payment: next(p, { status: 'captured', capturedAmount: toCapture }, now),
  };
}

export function refundableAmount(p: Payment): number {
  return p.capturedAmount - p.refundedAmount;
}

/** Partial refunds keep the payment `captured`; the last one flips it to `refunded`. */
export function refund(p: Payment, amount: number | undefined, now: Date): Transition {
  if (p.status !== 'captured') throw invalid(p, 'refund');
  const toRefund = amount ?? refundableAmount(p);
  assertPositiveInteger(toRefund, 'refund amount');
  if (toRefund > refundableAmount(p)) {
    throw new DomainError('VALIDATION', 'Refund exceeds the refundable balance', {
      refundable: refundableAmount(p),
      requested: toRefund,
    });
  }
  const refundedAmount = p.refundedAmount + toRefund;
  const full = refundedAmount === p.capturedAmount;
  return {
    event: 'payment.refunded',
    payment: next(p, { refundedAmount, status: full ? 'refunded' : 'captured' }, now),
  };
}
