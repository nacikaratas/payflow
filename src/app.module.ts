import { DynamicModule, Module } from '@nestjs/common';
import { Kysely } from 'kysely';
import { IdempotentExecutor } from './application/idempotency';
import { PaymentService } from './application/payment-service';
import { Clock, PspControl, UnitOfWork, WebhookQueue } from './application/ports';
import { PspRouter } from './application/psp-router';
import { OpsService } from './application/webhook-admin';
import { WebhookDeliveryService } from './application/webhook-delivery';
import { AppConfig } from './config';
import { PspGateway } from './domain/psp';
import { Database } from './infrastructure/db/schema';
import { KyselyUnitOfWork, PgIdempotencyStore } from './infrastructure/db/unit-of-work';
import { FetchWebhookSender } from './infrastructure/http-webhook-sender';
import { MockPsp } from './infrastructure/psp/mock-psp';
import {
  DemoSinkController,
  OpsController,
  PaymentsController,
  WebhooksController,
} from './interface/http/controllers';
import { CLOCK, UOW } from './tokens';

const QUEUE = Symbol('QUEUE');
export const ROUTER = Symbol('ROUTER');
export const DELIVERY = Symbol('DELIVERY');

export interface AppOptions {
  config: AppConfig;
  db: Kysely<Database>;
  queue: WebhookQueue;
  gateways?: PspGateway[];
  clock?: Clock;
}

@Module({})
export class AppModule {
  /** Composition root: the only place where ports are bound to adapters. */
  static register(options: AppOptions): DynamicModule {
    const { config } = options;
    const gateways = options.gateways ?? [
      new MockPsp('iyzisim', 'iz'),
      new MockPsp('stripesim', 'st'),
    ];
    const controls = gateways.filter((g): g is PspGateway & PspControl => 'setMode' in g);
    const clock = options.clock ?? (() => new Date());
    return {
      module: AppModule,
      controllers: [
        PaymentsController,
        WebhooksController,
        OpsController,
        ...(config.DEMO_MODE ? [DemoSinkController] : []),
      ],
      providers: [
        { provide: CLOCK, useValue: clock },
        { provide: UOW, useValue: new KyselyUnitOfWork(options.db) },
        { provide: QUEUE, useValue: options.queue },
        {
          provide: ROUTER,
          useValue: new PspRouter(gateways, {
            timeoutMs: config.PSP_TIMEOUT_MS,
            failureThreshold: config.BREAKER_FAILURE_THRESHOLD,
            cooldownMs: config.BREAKER_COOLDOWN_MS,
          }),
        },
        {
          provide: PaymentService,
          inject: [UOW, ROUTER, CLOCK],
          useFactory: (uow: UnitOfWork, router: PspRouter, c: Clock) =>
            new PaymentService(uow, router, c),
        },
        {
          provide: IdempotentExecutor,
          useValue: new IdempotentExecutor(
            new PgIdempotencyStore(options.db, config.IDEMPOTENCY_LOCK_TTL_MS),
          ),
        },
        {
          provide: DELIVERY,
          inject: [UOW, QUEUE, CLOCK],
          useFactory: (uow: UnitOfWork, queue: WebhookQueue, c: Clock) =>
            new WebhookDeliveryService(
              uow,
              queue,
              new FetchWebhookSender(),
              {
                maxAttempts: config.WEBHOOK_MAX_ATTEMPTS,
                timeoutMs: config.WEBHOOK_TIMEOUT_MS,
                backoff: {
                  baseMs: config.WEBHOOK_BACKOFF_BASE_MS,
                  capMs: config.WEBHOOK_BACKOFF_CAP_MS,
                  jitterRatio: 0.5,
                },
              },
              c,
            ),
        },
        { provide: WebhookDeliveryService, useExisting: DELIVERY },
        {
          provide: OpsService,
          inject: [UOW, QUEUE, ROUTER, CLOCK],
          useFactory: (uow: UnitOfWork, queue: WebhookQueue, router: PspRouter, c: Clock) =>
            new OpsService(uow, queue, router, controls, c),
        },
      ],
      exports: [DELIVERY, ROUTER],
    };
  }
}
