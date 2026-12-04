import 'reflect-metadata';
import { OutboxRelay } from './application/outbox-relay';
import { WebhookDeliveryService } from './application/webhook-delivery';
import { loadConfig } from './config';
import { createApp } from './create-app';
import { DELIVERY } from './app.module';
import { createDatabase } from './infrastructure/db/database';
import { KyselyUnitOfWork } from './infrastructure/db/unit-of-work';
import { BullMqWebhookQueue } from './infrastructure/queue/bullmq-webhook-queue';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const db = createDatabase(config.DATABASE_URL, config.DB_POOL_SIZE);
  const queue = new BullMqWebhookQueue(config.REDIS_URL, config.QUEUE_PREFIX);
  const app = await createApp({ config, db, queue });

  const relay = new OutboxRelay(new KyselyUnitOfWork(db), queue, {
    batchSize: config.OUTBOX_BATCH_SIZE,
    pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
    stalledAfterMs: config.WEBHOOK_BACKOFF_CAP_MS + config.WEBHOOK_TIMEOUT_MS,
  });
  if (config.RUN_RELAY) relay.start();
  if (config.RUN_WORKER) {
    const delivery = app.get<WebhookDeliveryService>(DELIVERY);
    queue.startWorker((job) => delivery.process(job), config.WEBHOOK_CONCURRENCY);
  }

  app.enableShutdownHooks();
  process.on('SIGTERM', () => {
    relay.stop();
    void queue.close();
  });
  await app.listen(config.PORT);
}

bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
