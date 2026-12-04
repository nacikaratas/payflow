import { PspRouter } from '../../src/application/psp-router';
import { PspUnavailableError } from '../../src/domain/errors';
import { PspGateway, PspResult } from '../../src/domain/psp';

function gateway(
  name: string,
  behaviour: () => Promise<PspResult>,
): PspGateway & { calls: number } {
  const g = {
    name,
    calls: 0,
    authorize: () => {
      g.calls++;
      return behaviour();
    },
    capture: () => behaviour(),
    refund: () => behaviour(),
  };
  return g;
}
const ok = (ref: string) => async (): Promise<PspResult> => ({ ok: true, reference: ref });
const down = (name: string) => async (): Promise<PspResult> => {
  throw new PspUnavailableError(name, 'boom');
};
const call = (g: PspGateway) =>
  g.authorize({ idempotencyKey: 'k', amount: 1, currency: 'TRY', cardToken: 't' });
const OPTIONS = { timeoutMs: 100, failureThreshold: 2, cooldownMs: 1_000 };

describe('PspRouter', () => {
  it('uses the preferred PSP and stops at the first definitive answer', async () => {
    const iyzi = gateway('iyzisim', ok('iz1'));
    const stripe = gateway('stripesim', ok('st1'));
    const router = new PspRouter([stripe, iyzi], OPTIONS);
    const out = await router.authorize('TRY', call);
    expect(out).toMatchObject({ kind: 'completed', psp: 'iyzisim' });
    expect(stripe.calls).toBe(0);
  });

  it('fails over on PspUnavailableError and logs both attempts', async () => {
    const router = new PspRouter(
      [gateway('iyzisim', down('iyzisim')), gateway('stripesim', ok('st'))],
      OPTIONS,
    );
    const out = await router.authorize('TRY', call);
    expect(out.kind).toBe('completed');
    expect(out.attempts.map((a) => a.outcome)).toEqual(['unavailable', 'approved']);
  });

  it('returns a decline as-is without trying the next PSP', async () => {
    const stripe = gateway('stripesim', ok('st'));
    const router = new PspRouter(
      [gateway('iyzisim', async () => ({ ok: false, code: 'declined', message: 'no' })), stripe],
      OPTIONS,
    );
    const out = await router.authorize('TRY', call);
    expect(out).toMatchObject({ kind: 'completed', result: { ok: false } });
    expect(stripe.calls).toBe(0);
  });

  it('reports unavailable when every PSP fails', async () => {
    const router = new PspRouter(
      [gateway('iyzisim', down('i')), gateway('stripesim', down('s'))],
      OPTIONS,
    );
    expect((await router.authorize('USD', call)).kind).toBe('unavailable');
  });

  it('times out a hung PSP and treats it as unavailable', async () => {
    const hung = gateway('iyzisim', () => new Promise<PspResult>(() => undefined));
    const router = new PspRouter([hung, gateway('stripesim', ok('st'))], OPTIONS);
    const out = await router.authorize('TRY', call);
    expect(out.attempts[0]).toMatchObject({ outcome: 'unavailable' });
    expect(out.attempts[0]?.detail).toMatch(/timed out/);
  });

  it('opens the breaker per PSP using the injected clock', async () => {
    let now = 0;
    const iyzi = gateway('iyzisim', down('iyzisim'));
    const router = new PspRouter([iyzi, gateway('stripesim', ok('st'))], {
      ...OPTIONS,
      now: () => now,
    });
    await router.authorize('TRY', call);
    await router.authorize('TRY', call);
    expect(router.health().find((h) => h.name === 'iyzisim')?.breaker).toBe('open');
    const callsBefore = iyzi.calls;
    const skipped = await router.authorize('TRY', call);
    expect(iyzi.calls).toBe(callsBefore);
    expect(skipped.attempts[0]?.outcome).toBe('skipped_breaker_open');
    now = 1_000;
    expect(router.health().find((h) => h.name === 'iyzisim')?.breaker).toBe('half_open');
  });

  it('onPsp never fails over', async () => {
    const stripe = gateway('stripesim', ok('st'));
    const router = new PspRouter([gateway('iyzisim', down('i')), stripe], OPTIONS);
    const out = await router.onPsp('iyzisim', 'capture', call);
    expect(out.kind).toBe('unavailable');
    expect(stripe.calls).toBe(0);
  });
});
