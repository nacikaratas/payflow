import { randomUUID } from 'node:crypto';
import { DomainError } from '../domain/errors';
import {
  authorize,
  capture,
  fail,
  newPayment,
  Payment,
  PaymentEventType,
  refund,
  Transition,
} from '../domain/payment';
import { Clock, PspAttemptRecord, StoredPspAttempt, Tx, UnitOfWork } from './ports';
import { PspRouter, RoutedOutcome } from './psp-router';

export interface CreatePaymentInput {
  amount: number;
  currency: string;
  cardToken: string;
  orderRef?: string;
}

export interface PaymentDetails {
  payment: Payment;
  attempts: StoredPspAttempt[];
  events: { id: number; type: string; createdAt: Date; publishedAt: Date | null }[];
}

/** What subscribers receive: the public view of a payment (never the card token). */
export function publicPayment(p: Payment): Record<string, unknown> {
  return {
    id: p.id,
    status: p.status,
    amount: p.amount,
    currency: p.currency,
    capturedAmount: p.capturedAmount,
    refundedAmount: p.refundedAmount,
    orderRef: p.orderRef,
    psp: p.psp,
    failureCode: p.failureCode,
    failureMessage: p.failureMessage,
    version: p.version,
  };
}

type Outcome =
  | { kind: 'done'; payment: Payment }
  | { kind: 'unavailable' }
  | { kind: 'declined'; message: string };

export class PaymentService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly router: PspRouter,
    private readonly clock: Clock,
  ) {}

  create(input: CreatePaymentInput): Promise<Payment> {
    return this.uow.run(async (tx) => {
      const transition = newPayment({ id: randomUUID(), ...input }, this.clock());
      await tx.payments.insert(transition.payment);
      await this.emit(tx, transition);
      return transition.payment;
    });
  }

  /**
   * The row lock is held across the PSP call on purpose: two concurrent requests for the same payment can
   * never both reach the PSP. The lock is per payment, so unrelated payments proceed in parallel.
   */
  async authorize(id: string): Promise<Payment> {
    const outcome = await this.uow.run(async (tx): Promise<Outcome> => {
      const payment = await this.lock(tx, id);
      authorize(payment, { psp: 'pending', reference: 'pending' }, this.clock()); // validates the transition
      const routed = await this.router.authorize(payment.currency, (psp) =>
        psp.authorize({
          idempotencyKey: `${payment.id}:authorize`,
          amount: payment.amount,
          currency: payment.currency,
          cardToken: payment.cardToken,
        }),
      );
      await tx.payments.addAttempts(payment.id, routed.attempts);
      if (routed.kind === 'unavailable') return { kind: 'unavailable' };
      const { result } = routed;
      const transition = result.ok
        ? authorize(payment, { psp: routed.psp, reference: result.reference }, this.clock())
        : fail(
            payment,
            { code: result.code, message: result.message, psp: routed.psp },
            this.clock(),
          );
      await this.persist(tx, transition);
      return { kind: 'done', payment: transition.payment };
    });
    return this.unwrap(outcome, 'authorization');
  }

  async capture(id: string, amount?: number): Promise<Payment> {
    const outcome = await this.uow.run(async (tx) => {
      const payment = await this.lock(tx, id);
      const transition = capture(payment, amount, this.clock()); // validates before touching the PSP
      return this.callPspThenApply(
        tx,
        payment,
        'capture',
        transition.payment.capturedAmount,
        transition,
      );
    });
    return this.unwrap(outcome, 'capture');
  }

  async refund(id: string, amount?: number): Promise<Payment> {
    const outcome = await this.uow.run(async (tx) => {
      const payment = await this.lock(tx, id);
      const transition = refund(payment, amount, this.clock());
      const refunded = transition.payment.refundedAmount - payment.refundedAmount;
      return this.callPspThenApply(tx, payment, 'refund', refunded, transition);
    });
    return this.unwrap(outcome, 'refund');
  }

  get(id: string): Promise<PaymentDetails> {
    return this.uow.run(async (tx) => {
      const payment = await tx.payments.findById(id);
      if (!payment) throw notFound(id);
      const [attempts, events] = await Promise.all([
        tx.payments.attempts(id),
        tx.outbox.forAggregate(id),
      ]);
      return {
        payment,
        attempts,
        events: events.map((e) => ({
          id: e.id,
          type: e.type,
          createdAt: e.createdAt,
          publishedAt: e.publishedAt,
        })),
      };
    });
  }

  list(limit = 50): Promise<Payment[]> {
    return this.uow.run((tx) => tx.payments.list(limit));
  }

  private async callPspThenApply(
    tx: Tx,
    payment: Payment,
    operation: 'capture' | 'refund',
    amount: number,
    transition: Transition,
  ): Promise<Outcome> {
    if (!payment.psp || !payment.pspReference) {
      throw new DomainError('CONFLICT', 'Payment has no PSP authorization to act on');
    }
    const reference = payment.pspReference;
    const seq = operation === 'capture' ? 1 : payment.refundedAmount; // distinct key per refund step
    const routed: RoutedOutcome = await this.router.onPsp(payment.psp, operation, (psp) =>
      psp[operation]({ idempotencyKey: `${payment.id}:${operation}:${seq}`, reference, amount }),
    );
    await tx.payments.addAttempts(payment.id, routed.attempts);
    if (routed.kind === 'unavailable') return { kind: 'unavailable' };
    if (!routed.result.ok) {
      return { kind: 'declined', message: `${routed.result.code}: ${routed.result.message}` };
    }
    await this.persist(tx, transition);
    return { kind: 'done', payment: transition.payment };
  }

  private async lock(tx: Tx, id: string): Promise<Payment> {
    const payment = await tx.payments.findByIdForUpdate(id);
    if (!payment) throw notFound(id);
    return payment;
  }

  /** State change + outbox event: same transaction, so they commit or roll back together. */
  private async persist(tx: Tx, transition: Transition): Promise<void> {
    await tx.payments.save(transition.payment);
    await this.emit(tx, transition);
  }

  private emit(tx: Tx, transition: { payment: Payment; event: PaymentEventType }): Promise<void> {
    return tx.outbox.append({
      aggregateId: transition.payment.id,
      type: transition.event,
      payload: { payment: publicPayment(transition.payment) },
    });
  }

  private unwrap(outcome: Outcome, what: string): Payment {
    switch (outcome.kind) {
      case 'done':
        return outcome.payment;
      case 'declined':
        throw new DomainError('PSP_DECLINED', `The PSP declined the ${what}: ${outcome.message}`);
      case 'unavailable':
        throw new DomainError('PSP_UNAVAILABLE', `No PSP could process the ${what}; safe to retry`);
    }
  }
}

function notFound(id: string): DomainError {
  return new DomainError('NOT_FOUND', `Payment ${id} not found`);
}

export type { PspAttemptRecord };
