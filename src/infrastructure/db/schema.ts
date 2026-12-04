import { ColumnType, Generated } from 'kysely';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface PaymentsTable {
  id: string;
  amount: number;
  currency: string;
  status: string;
  card_token: string;
  order_ref: string | null;
  psp: string | null;
  psp_reference: string | null;
  captured_amount: number;
  refunded_amount: number;
  failure_code: string | null;
  failure_message: string | null;
  version: number;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface PspAttemptsTable {
  id: Generated<number>;
  payment_id: string;
  psp: string;
  operation: string;
  outcome: string;
  detail: string | null;
  latency_ms: number;
  created_at: Timestamp;
}

export interface IdempotencyKeysTable {
  scope: string;
  key: string;
  request_hash: string;
  state: string;
  response_status: number | null;
  response_body: unknown | null;
  created_at: Timestamp;
}

export interface OutboxTable {
  id: Generated<number>;
  aggregate_id: string;
  type: string;
  payload: unknown;
  created_at: Timestamp;
  published_at: Date | null;
}

export interface WebhookEndpointsTable {
  id: string;
  url: string;
  secret: string;
  active: boolean;
  created_at: Timestamp;
}

export interface WebhookDeliveriesTable {
  id: Generated<number>;
  outbox_id: number;
  endpoint_id: string;
  status: string;
  attempts: number;
  replays: number;
  last_status: number | null;
  last_error: string | null;
  next_attempt_at: Date | null;
  delivered_at: Date | null;
  created_at: Timestamp;
}

export interface Database {
  payments: PaymentsTable;
  psp_attempts: PspAttemptsTable;
  idempotency_keys: IdempotencyKeysTable;
  outbox: OutboxTable;
  webhook_endpoints: WebhookEndpointsTable;
  webhook_deliveries: WebhookDeliveriesTable;
}
