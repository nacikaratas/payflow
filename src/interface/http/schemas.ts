import { z } from 'zod';

export const uuidParam = z.string().uuid();

export const createPaymentSchema = z.object({
  amount: z.number().int().positive().max(100_000_000_00),
  currency: z
    .string()
    .length(3)
    .regex(/^[A-Za-z]{3}$/),
  cardToken: z.string().min(1).max(100),
  orderRef: z.string().max(100).optional(),
});

export const amountBodySchema = z
  .object({ amount: z.number().int().positive().optional() })
  .default({});

export const createEndpointSchema = z.object({
  url: z
    .string()
    .url()
    .regex(/^https?:\/\//),
  secret: z.string().min(16).max(200).optional(),
});

export const deliveriesQuery = z.object({
  status: z.enum(['pending', 'delivered', 'dead']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const pspModeSchema = z.object({ mode: z.enum(['up', 'down', 'slow']) });

export const sinkModeSchema = z.object({ failing: z.boolean() });

export const idParam = z.coerce.number().int().positive();

export const idempotencyKeySchema = z
  .string({ required_error: 'Idempotency-Key header is required' })
  .min(8)
  .max(200);
