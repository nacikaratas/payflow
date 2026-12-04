import { z } from 'zod';

const bool = z
  .enum(['true', 'false'])
  .default('true')
  .transform((v) => v === 'true');
const boolOff = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');
const ms = (def: number) => z.coerce.number().int().min(1).default(def);

const schema = z.object({
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  CORS_ORIGIN: z.string().default('http://localhost:3001'),
  DB_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(20),
  RUN_RELAY: bool,
  RUN_WORKER: bool,
  OUTBOX_POLL_INTERVAL_MS: ms(500),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(50),
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(6),
  WEBHOOK_BACKOFF_BASE_MS: ms(2000),
  WEBHOOK_BACKOFF_CAP_MS: ms(300_000),
  WEBHOOK_TIMEOUT_MS: ms(5000),
  STALLED_AFTER_MS: ms(30_000),
  WEBHOOK_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
  PSP_TIMEOUT_MS: ms(3000),
  BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(3),
  BREAKER_COOLDOWN_MS: ms(10_000),
  IDEMPOTENCY_LOCK_TTL_MS: ms(30_000),
  DEMO_MODE: boolOff,
  QUEUE_PREFIX: z.string().default('payflow'),
});

export type AppConfig = z.infer<typeof schema>;

/** Validates the environment once at start-up so the app fails fast on bad configuration. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  return parsed.data;
}
