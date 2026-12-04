import { IdempotentExecutor } from '../../src/application/idempotency';
import { IdempotencyDecision, IdempotencyStore } from '../../src/application/ports';
import { DomainError } from '../../src/domain/errors';

class MemoryStore implements IdempotencyStore {
  rows = new Map<string, { hash: string; response?: { status: number; body: unknown } }>();
  async begin(scope: string, key: string, hash: string): Promise<IdempotencyDecision> {
    const id = `${scope}|${key}`;
    const row = this.rows.get(id);
    if (!row) {
      this.rows.set(id, { hash });
      return { kind: 'proceed' };
    }
    if (row.hash !== hash) throw new DomainError('IDEMPOTENCY_KEY_REUSED', 'reused');
    if (row.response) return { kind: 'replay', ...row.response };
    throw new DomainError('IDEMPOTENCY_IN_PROGRESS', 'busy');
  }
  async complete(scope: string, key: string, status: number, body: unknown) {
    const row = this.rows.get(`${scope}|${key}`);
    if (row) row.response = { status, body };
  }
  async release(scope: string, key: string) {
    this.rows.delete(`${scope}|${key}`);
  }
}

describe('IdempotentExecutor', () => {
  it('executes once and replays the stored response afterwards', async () => {
    const exec = new IdempotentExecutor(new MemoryStore());
    const work = jest.fn(async () => ({ status: 201, body: { id: 1 } }));
    const a = await exec.execute('s', 'k', { x: 1 }, work);
    const b = await exec.execute('s', 'k', { x: 1 }, work);
    expect(work).toHaveBeenCalledTimes(1);
    expect(a.replayed).toBe(false);
    expect(b).toEqual({ status: 201, body: { id: 1 }, replayed: true });
  });

  it('rejects a reused key with a different request', async () => {
    const exec = new IdempotentExecutor(new MemoryStore());
    await exec.execute('s', 'k', { x: 1 }, async () => ({ status: 200, body: 1 }));
    await expect(
      exec.execute('s', 'k', { x: 2 }, async () => ({ status: 200, body: 1 })),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  });

  it('releases the key when the work fails, so the client can retry', async () => {
    const exec = new IdempotentExecutor(new MemoryStore());
    await expect(
      exec.execute('s', 'k', null, async () => Promise.reject(new Error('psp down'))),
    ).rejects.toThrow();
    const retry = await exec.execute('s', 'k', null, async () => ({ status: 200, body: 'ok' }));
    expect(retry.replayed).toBe(false);
  });

  it('scopes keys per endpoint', async () => {
    const exec = new IdempotentExecutor(new MemoryStore());
    const work = jest.fn(async () => ({ status: 200, body: 1 }));
    await exec.execute('POST /a', 'k', null, work);
    await exec.execute('POST /b', 'k', null, work);
    expect(work).toHaveBeenCalledTimes(2);
  });
});
