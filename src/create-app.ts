import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json } from 'express';
import { AppModule, AppOptions } from './app.module';
import { AllExceptionsFilter } from './interface/http/exception.filter';

export async function createApp(
  options: AppOptions & { logger?: false },
): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule.register(options), {
    logger: options.logger ?? ['log', 'warn', 'error'],
    rawBody: true,
    bodyParser: false,
  });
  // rawBody: the demo webhook sink must verify the HMAC over the exact bytes that were signed.
  app.use(
    json({
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody: Buffer }).rawBody = buf;
      },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableCors({ origin: options.config.CORS_ORIGIN.split(',') });
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('payflow')
      .setDescription(
        'Payment orchestration: idempotent API, PSP routing with failover, transactional outbox, ' +
          'HMAC-signed webhooks with exponential backoff and a dead-letter queue.',
      )
      .setVersion('1.0.0')
      .build(),
  );
  SwaggerModule.setup('docs', app, document);
  return app;
}
