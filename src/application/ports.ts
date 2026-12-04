import { Payment } from '../domain/payment';
import { PspMode } from '../domain/psp';

export type Clock = () => Date;

export interface PspAttemptRecord {
  psp: string;
  operation: 'authorize' | 'capture' | 'refund';
  outcome: 'approved' | 'declined' | 'unavailable' | 'skipped_breaker_open';
  detail: string | null;
  latencyMs: number;
}

export interface StoredPspAttempt extends PspAttemptRecord {
  id: number;
  createdAt: Date;
}

export interface PaymentRepository {
  insert(payment: Payment): Promise<void>;
  findById(id: string): Promise<Payment | null>;
  /** SELECT ... FOR UPDATE: serialises every state change of ONE payment across all processes. */
  findByIdForUpdate(id: string): Promise<Payment | null>;
  /** Optimistic guard on top of the row lock: updates only if `version` still matches. */
  save(payment: Payment): Promise<void>;
  list(limit: number): Promise<Payment[]>;
  addAttempts(paymentId: string, attempts: PspAttemptRecord[]): Promise<void>;
  attempts(paymentId: string): Promise<StoredPspAttempt[]>;
}

export interface OutboxEvent {
  id: number;
  aggregateId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export interface OutboxStats {
  pending: number;
  oldestPendingAgeMs: number;
}

export interface OutboxRepository {
  append(event: {
    aggregateId: string;
    type: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
  /** FOR UPDATE SKIP LOCKED: concurrent relays take disjoint batches and never block each other. */
  claimUnpublished(limit: number): Promise<OutboxEvent[]>;
  markPublished(ids: number[]): Promise<void>;
  forAggregate(aggregateId: string): Promise<(OutboxEvent & { publishedAt: Date | null })[]>;
  stats(): Promise<OutboxStats>;
}

export interface WebhookEndpoint {
  id: string;
  url: string;
  secret: string;
  active: boolean;
  createdAt: Date;
}

export type DeliveryStatus = 'pending' | 'delivered' | 'dead';

export interface WebhookDelivery {
  id: number;
  outboxId: number;
  endpointId: string;
  endpointUrl: string;
  eventType: string;
  status: DeliveryStatus;
  attempts: number;
  replays: number;
  lastStatus: number | null;
  lastError: string | null;
  nextAttemptAt: Date | null;
  deliveredAt: Date | null;
  createdAt: Date;
}

export interface DeliveryContext {
  delivery: WebhookDelivery;
  endpoint: WebhookEndpoint;
  event: OutboxEvent;
}

export interface WebhookRepository {
  createEndpoint(endpoint: WebhookEndpoint): Promise<void>;
  endpoints(): Promise<WebhookEndpoint[]>;
  activeEndpoints(): Promise<WebhookEndpoint[]>;
  /** Idempotent: returns the existing rows when the (event, endpoint) pair was already fanned out. */
  createDeliveries(pairs: { outboxId: number; endpointId: string }[]): Promise<WebhookDelivery[]>;
  context(deliveryId: number): Promise<DeliveryContext | null>;
  recordAttempt(
    deliveryId: number,
    result: {
      attempts: number;
      status: DeliveryStatus;
      httpStatus: number | null;
      error: string | null;
      nextAttemptAt: Date | null;
    },
  ): Promise<void>;
  /** dead -> pending, attempts reset, replays + 1. Returns null if the delivery is not dead. */
  requeueDead(deliveryId: number): Promise<WebhookDelivery | null>;
  list(filter: { status?: DeliveryStatus; limit: number }): Promise<WebhookDelivery[]>;
  counts(): Promise<Record<DeliveryStatus, number>>;
  /** Pending deliveries whose next attempt is overdue: their queue job was probably lost. */
  stalled(olderThanMs: number, limit: number): Promise<WebhookDelivery[]>;
}

export interface Tx {
  payments: PaymentRepository;
  outbox: OutboxRepository;
  webhooks: WebhookRepository;
}

export interface UnitOfWork {
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
}

export type IdempotencyDecision =
  { kind: 'proceed' } | { kind: 'replay'; status: number; body: unknown };

export interface IdempotencyStore {
  begin(scope: string, key: string, requestHash: string): Promise<IdempotencyDecision>;
  complete(scope: string, key: string, status: number, body: unknown): Promise<void>;
  release(scope: string, key: string): Promise<void>;
}

export interface DeliveryJob {
  deliveryId: number;
  attempt: number;
  replays: number;
}

export interface QueueCounts {
  waiting: number;
  active: number;
  delayed: number;
  deadLetter: number;
}

export interface WebhookQueue {
  /** Must be idempotent per (deliveryId, replays, attempt): the relay may enqueue twice after a crash. */
  enqueue(job: DeliveryJob, delayMs?: number): Promise<void>;
  deadLetter(job: DeliveryJob, reason: string): Promise<void>;
  counts(): Promise<QueueCounts>;
}

export interface WebhookSender {
  /** Resolves with the HTTP status for ANY response; rejects on network error / timeout. */
  post(req: {
    url: string;
    body: string;
    headers: Record<string, string>;
    timeoutMs: number;
  }): Promise<{ status: number }>;
}

/** Test/demo hook implemented by the mock PSPs. */
export interface PspControl {
  readonly name: string;
  mode(): PspMode;
  setMode(mode: PspMode): void;
}
