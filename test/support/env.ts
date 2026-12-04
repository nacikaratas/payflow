import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { INestApplication } from '@nestjs/common';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Kysely } from 'kysely';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import 'reflect-metadata';
import { DELIVERY } from '../../src/app.module';
import { OutboxRelay } from '../../src/application/outbox-relay';
import { WebhookDeliveryService } from '../../src/application/webhook-delivery';
import { AppConfig, loadConfig } from '../../src/config';
import { createApp } from '../../src/create-app';
import { createDatabase } from '../../src/infrastructure/db/database';
import { migrateUp } from '../../src/infrastructure/db/migrate';
import { Database } from '../../src/infrastructure/db/schema';
import { KyselyUnitOfWork } from '../../src/infrastructure/db/unit-of-work';
import { MockPsp } from '../../src/infrastructure/psp/mock-psp';
import { BullMqWebhookQueue } from '../../src/infrastructure/queue/bullmq-webhook-queue';

export interface ReceivedWebhook {
  headers: IncomingMessage['headers'];
  body: string;
}

export interface Receiver {
  url: string;
  received: ReceivedWebhook[];
  /** Status codes returned in order; once exhausted the receiver answers `fallback`. */
  script: number[];
  fallback: number;
  close(): Promise<void>;
}

export async function startReceiver(): Promise<Receiver> {
  const receiver: Receiver = {
    url: '',
    received: [],
    script: [],
    fallback: 200,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      receiver.received.push({
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.statusCode = receiver.script.shift() ?? receiver.fallback;
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  receiver.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  return receiver;
}

export interface TestEnv {
  pg: StartedPostgreSqlContainer;
  redis: StartedTestContainer;
  url: string;
  db: Kysely<Database>;
  config: AppConfig;
  app: INestApplication;
  queue: BullMqWebhookQueue;
  relay: OutboxRelay;
  delivery: WebhookDeliveryService;
  iyzisim: MockPsp;
  stripesim: MockPsp;
  stop(): Promise<void>;
}

/** Real PostgreSQL 16 + real Redis 7 in Docker; schema from the project's own SQL migrations. */
export async function startTestEnv(
  overrides: Record<string, string> = {},
  options: { worker?: boolean; relay?: boolean } = {},
): Promise<TestEnv> {
  const [pg, redis] = await Promise.all([
    new PostgreSqlContainer('postgres:16-alpine').start(),
    new GenericContainer('redis:7-alpine').withExposedPorts(6379).start(),
  ]);
  const url = pg.getConnectionUri();
  await migrateUp(url);
  const config = loadConfig({
    DATABASE_URL: url,
    REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`,
    WEBHOOK_BACKOFF_BASE_MS: '40',
    WEBHOOK_BACKOFF_CAP_MS: '200',
    WEBHOOK_MAX_ATTEMPTS: '4',
    WEBHOOK_TIMEOUT_MS: '1000',
    OUTBOX_POLL_INTERVAL_MS: '30',
    PSP_TIMEOUT_MS: '300',
    BREAKER_COOLDOWN_MS: '400',
    DEMO_MODE: 'false',
    ...overrides,
  });
  const db = createDatabase(url, config.DB_POOL_SIZE);
  const queue = new BullMqWebhookQueue(config.REDIS_URL, config.QUEUE_PREFIX);
  const iyzisim = new MockPsp('iyzisim', 'iz', 5_000);
  const stripesim = new MockPsp('stripesim', 'st', 5_000);
  const app = await createApp({ config, db, queue, gateways: [iyzisim, stripesim], logger: false });
  await app.init();
  const delivery = app.get<WebhookDeliveryService>(DELIVERY);
  const relay = new OutboxRelay(new KyselyUnitOfWork(db), queue, {
    batchSize: config.OUTBOX_BATCH_SIZE,
    pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
    stalledAfterMs: 60_000,
  });
  if (options.relay) relay.start();
  if (options.worker) queue.startWorker((job) => delivery.process(job), config.WEBHOOK_CONCURRENCY);
  return {
    pg,
    redis,
    url,
    db,
    config,
    app,
    queue,
    relay,
    delivery,
    iyzisim,
    stripesim,
    async stop() {
      relay.stop();
      await queue.close();
      await app.close();
      await db.destroy();
      await Promise.all([pg.stop(), redis.stop()]);
    },
  };
}

export async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
