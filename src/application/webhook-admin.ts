import { randomBytes, randomUUID } from 'node:crypto';
import {
  Clock,
  OutboxStats,
  PspControl,
  QueueCounts,
  UnitOfWork,
  WebhookEndpoint,
  WebhookQueue,
} from './ports';
import { PspHealth, PspRouter } from './psp-router';
import { DomainError } from '../domain/errors';
import { PspMode } from '../domain/psp';

/** Endpoint registration + operational read models (stats, PSP health). */
export class OpsService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly queue: WebhookQueue,
    private readonly router: PspRouter,
    private readonly controls: readonly PspControl[],
    private readonly clock: Clock,
  ) {}

  createEndpoint(input: { url: string; secret?: string }): Promise<WebhookEndpoint> {
    const endpoint: WebhookEndpoint = {
      id: randomUUID(),
      url: input.url,
      secret: input.secret ?? `whsec_${randomBytes(24).toString('hex')}`,
      active: true,
      createdAt: this.clock(),
    };
    return this.uow.run(async (tx) => {
      await tx.webhooks.createEndpoint(endpoint);
      return endpoint;
    });
  }

  endpoints(): Promise<WebhookEndpoint[]> {
    return this.uow.run((tx) => tx.webhooks.endpoints());
  }

  async stats(): Promise<{
    outbox: OutboxStats;
    deliveries: Record<string, number>;
    queue: QueueCounts;
  }> {
    const [outbox, deliveries] = await this.uow.run(
      async (tx) => [await tx.outbox.stats(), await tx.webhooks.counts()] as const,
    );
    return { outbox, deliveries, queue: await this.queue.counts() };
  }

  psps(): (PspHealth & { mode: PspMode | null })[] {
    return this.router.health().map((h) => ({
      ...h,
      mode: this.controls.find((c) => c.name === h.name)?.mode() ?? null,
    }));
  }

  setPspMode(name: string, mode: PspMode): void {
    const control = this.controls.find((c) => c.name === name);
    if (!control) throw new DomainError('NOT_FOUND', `PSP ${name} not found or not controllable`);
    control.setMode(mode);
  }
}
