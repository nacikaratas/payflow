import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { UnitOfWork } from '../../application/ports';
import { UOW } from '../../tokens';
import { z } from 'zod';
import { IdempotentExecutor } from '../../application/idempotency';
import { OpsService } from '../../application/webhook-admin';
import { PaymentService, publicPayment } from '../../application/payment-service';
import { WebhookDeliveryService } from '../../application/webhook-delivery';
import { Payment } from '../../domain/payment';
import { verifySignature } from '../../domain/webhook';
import {
  amountBodySchema,
  createEndpointSchema,
  createPaymentSchema,
  deliveriesQuery,
  idempotencyKeySchema,
  idParam,
  pspModeSchema,
  sinkModeSchema,
  uuidParam,
} from './schemas';
import { ZodPipe } from './zod.pipe';

const ID = new ZodPipe(uuidParam);
type Input<T extends z.ZodTypeAny> = z.infer<T>;

const view = (p: Payment) => ({
  ...publicPayment(p),
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: true,
  description:
    'Retrying with the same key returns the original response; reusing it with another body is a 422.',
};

@ApiTags('Payments')
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly payments: PaymentService,
    private readonly idempotency: IdempotentExecutor,
  ) {}

  /** Runs `work` once per Idempotency-Key and marks replays with a response header. */
  private async once(
    key: string | undefined,
    scope: string,
    request: unknown,
    res: Response,
    work: () => Promise<{ status: number; body: unknown }>,
  ): Promise<unknown> {
    const parsed = new ZodPipe(idempotencyKeySchema).transform(key, { type: 'custom' });
    const result = await this.idempotency.execute(scope, parsed, request, work);
    res.status(result.status);
    if (result.replayed) res.setHeader('idempotent-replayed', 'true');
    return result.body;
  }

  @Post()
  @ApiOperation({ summary: 'Create a payment (state: created)' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  create(
    @Body(new ZodPipe(createPaymentSchema)) body: Input<typeof createPaymentSchema>,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.once(key, 'POST /payments', body, res, async () => ({
      status: 201,
      body: view(await this.payments.create(body)),
    }));
  }

  @Post(':id/authorize')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Authorize via the routed PSP (with failover). Declines move the payment to `failed`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  authorize(
    @Param('id', ID) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.once(key, `POST /payments/${id}/authorize`, null, res, async () => ({
      status: 200,
      body: view(await this.payments.authorize(id)),
    }));
  }

  @Post(':id/capture')
  @HttpCode(200)
  @ApiOperation({ summary: 'Capture the authorized amount (or a smaller amount)' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  capture(
    @Param('id', ID) id: string,
    @Body(new ZodPipe(amountBodySchema)) body: Input<typeof amountBodySchema>,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.once(key, `POST /payments/${id}/capture`, body, res, async () => ({
      status: 200,
      body: view(await this.payments.capture(id, body.amount)),
    }));
  }

  @Post(':id/refund')
  @HttpCode(200)
  @ApiOperation({ summary: 'Refund fully or partially' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  refund(
    @Param('id', ID) id: string,
    @Body(new ZodPipe(amountBodySchema)) body: Input<typeof amountBodySchema>,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.once(key, `POST /payments/${id}/refund`, body, res, async () => ({
      status: 200,
      body: view(await this.payments.refund(id, body.amount)),
    }));
  }

  @Get()
  @ApiOperation({ summary: 'Latest payments' })
  async list() {
    return (await this.payments.list()).map(view);
  }

  @Get(':id')
  @ApiOperation({ summary: 'A payment with its PSP attempt trail and event timeline' })
  async get(@Param('id', ID) id: string) {
    const d = await this.payments.get(id);
    return { ...view(d.payment), attempts: d.attempts, events: d.events };
  }
}

@ApiTags('Webhooks')
@Controller()
export class WebhooksController {
  constructor(
    private readonly ops: OpsService,
    private readonly deliveries: WebhookDeliveryService,
  ) {}

  @Post('webhook-endpoints')
  @ApiOperation({ summary: 'Register an endpoint. The signing secret is returned once.' })
  create(@Body(new ZodPipe(createEndpointSchema)) body: Input<typeof createEndpointSchema>) {
    return this.ops.createEndpoint(body);
  }

  @Get('webhook-endpoints')
  async endpoints() {
    const all = await this.ops.endpoints();
    return all.map(({ secret: _secret, ...rest }) => rest); // secrets are never listed
  }

  @Get('webhook-deliveries')
  @ApiOperation({ summary: 'Delivery log; filter status=dead for the dead-letter queue' })
  list(@Query(new ZodPipe(deliveriesQuery)) q: Input<typeof deliveriesQuery>) {
    return this.deliveries.list(q.status, q.limit);
  }

  @Post('webhook-deliveries/:id/retry')
  @HttpCode(202)
  @ApiOperation({ summary: 'Replay a dead-lettered delivery with a fresh attempt budget' })
  retry(@Param('id', new ZodPipe(idParam)) id: number) {
    return this.deliveries.replay(id);
  }
}

@ApiTags('Operations')
@Controller()
export class OpsController {
  constructor(private readonly ops: OpsService) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Get('stats')
  @ApiOperation({ summary: 'Outbox lag, delivery counts and queue depth' })
  stats() {
    return this.ops.stats();
  }

  @Get('psps')
  @ApiOperation({ summary: 'PSP health: circuit-breaker state and simulated mode' })
  psps() {
    return this.ops.psps();
  }

  @Put('psps/:name/mode')
  @ApiOperation({ summary: 'Simulate a PSP outage (mock PSPs only): up | down | slow' })
  setMode(
    @Param('name') name: string,
    @Body(new ZodPipe(pspModeSchema)) body: Input<typeof pspModeSchema>,
  ) {
    this.ops.setPspMode(name, body.mode);
    return this.ops.psps();
  }
}

/** Demo receiver: verifies the HMAC signature and can be switched to fail, to exercise retries and the DLQ. */
@ApiTags('Demo')
@Controller('demo')
export class DemoSinkController {
  private failing = false;
  readonly received: { eventId: string; type: string; attempt: string; verified: boolean }[] = [];

  constructor(@Inject(UOW) private readonly uow: UnitOfWork) {}

  @Post('webhook-sink')
  @HttpCode(200)
  async sink(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const raw = (req as Request & { rawBody?: Buffer }).rawBody?.toString('utf8') ?? '';
    const header = String(req.headers['x-payflow-signature'] ?? '');
    const secrets = (await this.uow.run((tx) => tx.webhooks.endpoints())).map((e) => e.secret);
    const verified = secrets.some((s) =>
      verifySignature(s, raw, header, Math.floor(Date.now() / 1000)),
    );
    const parsed = JSON.parse(raw || '{}') as { type?: string };
    this.received.push({
      eventId: String(req.headers['x-payflow-event-id']),
      type: parsed.type ?? '?',
      attempt: String(req.headers['x-payflow-delivery-attempt']),
      verified,
    });
    if (this.received.length > 200) this.received.shift();
    if (this.failing) {
      res.status(503);
      return { error: 'sink is failing on purpose' };
    }
    if (!verified) {
      res.status(401);
      return { error: 'bad signature' };
    }
    return { ok: true };
  }

  @Put('webhook-sink/mode')
  setMode(@Body(new ZodPipe(sinkModeSchema)) body: Input<typeof sinkModeSchema>) {
    this.failing = body.failing;
    return { failing: this.failing };
  }

  @Get('webhook-sink/received')
  list() {
    return { failing: this.failing, received: this.received };
  }
}
