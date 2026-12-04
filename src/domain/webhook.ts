import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** `t=<unix>,v1=<hex hmac-sha256 of "<t>.<body>">` — the timestamp is signed so replays can be rejected. */
export function signPayload(secret: string, body: string, timestampSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${body}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export function verifySignature(
  secret: string,
  body: string,
  header: string,
  nowSeconds: number,
  toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS,
): boolean {
  const parts = Object.fromEntries(
    header.split(',').map((kv) => kv.split('=') as [string, string]),
  );
  const t = Number(parts.t);
  const given = parts.v1;
  if (!Number.isInteger(t) || !given) return false;
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return false;
  const expected = signPayload(secret, body, t).split('v1=')[1] ?? '';
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface BackoffPolicy {
  baseMs: number;
  capMs: number;
  /** 0..1 — fraction of the delay that is randomised, to avoid synchronized retry storms. */
  jitterRatio: number;
}

/** Exponential backoff with a cap and "equal jitter": delay in [d*(1-j), d]. attempt starts at 1. */
export function backoffDelayMs(
  attempt: number,
  policy: BackoffPolicy,
  random: () => number = Math.random,
): number {
  const exp = Math.min(policy.capMs, policy.baseMs * 2 ** (Math.max(1, attempt) - 1));
  const jitter = exp * policy.jitterRatio * random();
  return Math.round(exp - jitter);
}
