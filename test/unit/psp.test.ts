import { CircuitBreaker, pspPreference } from '../../src/domain/psp';

describe('pspPreference', () => {
  const all = ['stripesim', 'iyzisim'];
  it('prefers the local acquirer for TRY and keeps the other as fallback', () => {
    expect(pspPreference('TRY', all)).toEqual(['iyzisim', 'stripesim']);
  });
  it('prefers the international PSP for other currencies', () => {
    expect(pspPreference('eur', all)).toEqual(['stripesim', 'iyzisim']);
  });
  it('ignores a preferred PSP that is not registered', () => {
    expect(pspPreference('TRY', ['stripesim'])).toEqual(['stripesim']);
  });
});

describe('CircuitBreaker', () => {
  it('stays closed below the failure threshold and resets on success', () => {
    const b = new CircuitBreaker(3, 1000);
    b.recordFailure(0);
    b.recordFailure(1);
    expect(b.state(2)).toBe('closed');
    b.recordSuccess();
    b.recordFailure(3);
    b.recordFailure(4);
    expect(b.state(5)).toBe('closed');
  });

  it('opens after N consecutive failures and rejects calls during the cooldown', () => {
    const b = new CircuitBreaker(3, 1000);
    [0, 1, 2].forEach((t) => b.recordFailure(t));
    expect(b.state(500)).toBe('open');
    expect(b.tryAcquire(500)).toBe(false);
  });

  it('goes half-open after the cooldown and lets exactly one probe through', () => {
    const b = new CircuitBreaker(2, 1000);
    b.recordFailure(0);
    b.recordFailure(0);
    expect(b.state(1000)).toBe('half_open');
    expect(b.tryAcquire(1000)).toBe(true);
    expect(b.tryAcquire(1001)).toBe(false);
  });

  it('closes again when the probe succeeds and re-opens when it fails', () => {
    const b = new CircuitBreaker(2, 1000);
    b.recordFailure(0);
    b.recordFailure(0);
    expect(b.tryAcquire(1000)).toBe(true);
    b.recordFailure(1000);
    expect(b.state(1500)).toBe('open');
    expect(b.tryAcquire(2000)).toBe(true);
    b.recordSuccess();
    expect(b.state(2001)).toBe('closed');
    expect(b.consecutiveFailures).toBe(0);
  });
});
