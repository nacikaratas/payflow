export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';

export interface Payment {
  id: string;
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';
  amount: number;
  currency: string;
  capturedAmount: number;
  refundedAmount: number;
  orderRef: string | null;
  psp: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: string;
}

export interface Attempt {
  id: number;
  psp: string;
  operation: string;
  outcome: 'approved' | 'declined' | 'unavailable' | 'skipped_breaker_open';
  detail: string | null;
  latencyMs: number;
}

export interface PaymentDetail extends Payment {
  attempts: Attempt[];
  events: { id: number; type: string; createdAt: string; publishedAt: string | null }[];
}

export interface Delivery {
  id: number;
  eventType: string;
  endpointUrl: string;
  status: 'pending' | 'delivered' | 'dead';
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
}

export interface Psp {
  name: string;
  breaker: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  mode: 'up' | 'down' | 'slow' | null;
}

export interface Stats {
  outbox: { pending: number; oldestPendingAgeMs: number };
  deliveries: Record<string, number>;
  queue: { waiting: number; active: number; delayed: number; deadLetter: number };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function uuid(): string {
  return crypto.randomUUID();
}

export async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  idempotent = false,
): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(idempotent ? { 'idempotency-key': uuid() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    const e = json?.error;
    throw new ApiError(res.status, e?.code ?? 'ERROR', e?.message ?? res.statusText);
  }
  return json as T;
}

export const money = (minor: number, currency: string): string =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).format(minor / 100);
