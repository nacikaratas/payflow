import { backoffDelayMs, signPayload, verifySignature } from '../../src/domain/webhook';

describe('webhook signature', () => {
  const body = '{"id":"evt_1"}';
  it('round-trips', () => {
    const header = signPayload('s3cret', body, 1_000);
    expect(header).toMatch(/^t=1000,v1=[0-9a-f]{64}$/);
    expect(verifySignature('s3cret', body, header, 1_010)).toBe(true);
  });
  it('rejects a tampered body, a wrong secret and malformed headers', () => {
    const header = signPayload('s3cret', body, 1_000);
    expect(verifySignature('s3cret', body + ' ', header, 1_000)).toBe(false);
    expect(verifySignature('other', body, header, 1_000)).toBe(false);
    expect(verifySignature('s3cret', body, 'garbage', 1_000)).toBe(false);
    expect(verifySignature('s3cret', body, 't=1000,v1=abcd', 1_000)).toBe(false);
  });
  it('rejects replays outside the tolerance window', () => {
    const header = signPayload('s3cret', body, 1_000);
    expect(verifySignature('s3cret', body, header, 1_000 + 301)).toBe(false);
    expect(verifySignature('s3cret', body, header, 1_000 - 301)).toBe(false);
    expect(verifySignature('s3cret', body, header, 1_000 + 300)).toBe(true);
  });
});

describe('backoffDelayMs', () => {
  const policy = { baseMs: 1_000, capMs: 30_000, jitterRatio: 0.5 };
  it('doubles per attempt without jitter', () => {
    const noJitter = { ...policy, jitterRatio: 0 };
    expect([1, 2, 3, 4].map((a) => backoffDelayMs(a, noJitter))).toEqual([1000, 2000, 4000, 8000]);
  });
  it('is capped', () => {
    expect(backoffDelayMs(20, { ...policy, jitterRatio: 0 })).toBe(30_000);
  });
  it('jitter only ever shortens the delay, by at most jitterRatio', () => {
    expect(backoffDelayMs(3, policy, () => 0)).toBe(4000);
    expect(backoffDelayMs(3, policy, () => 1)).toBe(2000);
    for (let i = 0; i < 100; i++) {
      const d = backoffDelayMs(3, policy);
      expect(d).toBeGreaterThanOrEqual(2000);
      expect(d).toBeLessThanOrEqual(4000);
    }
  });
});
