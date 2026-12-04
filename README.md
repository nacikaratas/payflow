# payflow

[![CI](https://github.com/nacikaratas/payflow/actions/workflows/ci.yml/badge.svg)](https://github.com/nacikaratas/payflow/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![NestJS](https://img.shields.io/badge/NestJS-11-e0234e)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-336791)
![Redis](https://img.shields.io/badge/Redis-BullMQ-dc382d)
![Tests](https://img.shields.io/badge/tests-73%20passing-brightgreen)
![License](https://img.shields.io/badge/license-MIT-green)

**Payment orchestration that survives the failures money systems actually have:** retried requests, double-clicks,
a PSP outage mid-checkout, a crashed worker, a customer endpoint that is down for an hour.

Day 3 of the _Ledgerline_ series — the payments layer on top of [ledger-core](https://github.com/nacikaratas/ledger-core) (double-entry ledger) and [tenant-forge](https://github.com/nacikaratas/tenant-forge) (multi-tenant core).

![Console](docs/screenshots/01-console-overview.png)

## What it demonstrates

| Problem                                   | Solution                                                                                                  | Proof                                                      |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Client retries a request after a timeout  | `Idempotency-Key` + stored response replay; PSP-side idempotency keys                                     | `idempotency` tests, retried capture never touches the PSP |
| Two requests hit the same payment at once | `SELECT … FOR UPDATE` per payment + optimistic `version` guard                                            | 20 parallel captures → 1×200, 19×409, 1 PSP call           |
| A PSP is down                             | Preference routing (TRY → local acquirer), failover on **technical** errors only, per-PSP circuit breaker | attempt trail + breaker tests                              |
| "State changed but the webhook was lost"  | **Transactional outbox** written in the same transaction as the state change                              | outbox tests incl. crash recovery                          |
| Many relay workers                        | `FOR UPDATE SKIP LOCKED` → disjoint batches                                                               | 6 concurrent relays publish 300 events exactly once        |
| Customer endpoint is flaky                | HMAC-signed webhooks, exponential backoff + jitter, **dead-letter queue**, operator replay                | webhook e2e tests (real Redis + HTTP receiver)             |
| Money invariants                          | `CHECK` constraints in PostgreSQL, not only in code                                                       | bypass-the-app test                                        |

![Race](docs/screenshots/03-concurrent-capture-race.png)

## Architecture

```mermaid
flowchart LR
  C[Client] -->|POST /payments/:id/capture<br/>Idempotency-Key| API
  subgraph API[NestJS API]
    direction TB
    IDEM[Idempotent executor] --> SVC[PaymentService<br/>state machine]
    SVC --> ROUTER[PSP router<br/>failover + circuit breaker]
  end
  ROUTER --> P1[iyzisim<br/>mock PSP]
  ROUTER --> P2[stripesim<br/>mock PSP]
  SVC -->|same transaction| PG[(PostgreSQL<br/>payments + outbox)]
  PG -->|FOR UPDATE SKIP LOCKED| RELAY[Outbox relay]
  RELAY -->|after commit| Q[(Redis / BullMQ)]
  Q --> W[Webhook worker]
  W -->|HMAC-signed POST| EP[Merchant endpoint]
  W -->|attempts, next_attempt_at, dead| PG
  W -.->|after N failures| DLQ[(Dead-letter queue)]
```

Domain → application (use cases, ports) → infrastructure (Kysely, BullMQ, mock PSPs) → interface (REST). The domain layer
(`src/domain`) has no framework imports and holds the payment state machine, routing preference, circuit breaker, HMAC signing and backoff maths.

```mermaid
stateDiagram-v2
  [*] --> created
  created --> authorized: PSP approves
  created --> failed: PSP declines
  authorized --> captured: capture (full or partial)
  captured --> captured: partial refund
  captured --> refunded: refund the rest
  refunded --> [*]
  failed --> [*]
```

## Features

- Payment state machine `created → authorized → captured → refunded / failed`, partial capture, partial refunds
- Two mock PSPs (`iyzisim`, `stripesim`) with sandbox-style card tokens (`tok_ok`, `tok_declined`, `tok_expired`), outage and latency simulation
- Routing by currency, failover on unavailability/timeout, sticky routing for capture/refund, circuit breaker (closed → open → half-open probe)
- Idempotent API (replay, key reuse detection, in-progress detection, crashed-holder takeover)
- Transactional outbox + relay (batch, `SKIP LOCKED`, stalled-delivery sweeper)
- Webhooks: HMAC-SHA256 signature with signed timestamp, stable event ids, exponential backoff with jitter, DLQ, replay endpoint, secrets never listed
- Next.js console: create/authorize/capture/refund, event timeline, PSP attempt trail, PSP health toggles, delivery log with replay
- OpenAPI at `/docs`, central error shape, zod-validated config and input

## Tech stack

NestJS 11 · TypeScript (strict) · PostgreSQL 16 · Kysely + node-pg-migrate (plain SQL) · Redis 7 + BullMQ · zod · Next.js 15 ·
Jest + Testcontainers (real PostgreSQL **and** Redis) · Docker Compose · GitHub Actions.

## Quick start

```bash
docker compose up --build
```

| URL                                            | What                                                                                                      |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| http://localhost:3001                          | console                                                                                                   |
| http://localhost:3000/docs                     | Swagger UI                                                                                                |
| `POST http://localhost:3000/demo/webhook-sink` | built-in receiver that verifies signatures (`PUT /demo/webhook-sink/mode {"failing":true}` makes it fail) |

Register the demo receiver and try a payment:

```bash
curl -s -XPOST localhost:3000/webhook-endpoints -H 'content-type: application/json' \
  -d '{"url":"http://localhost:3000/demo/webhook-sink"}'

ID=$(curl -s -XPOST localhost:3000/payments -H 'content-type: application/json' -H 'Idempotency-Key: demo-0001' \
  -d '{"amount":12500,"currency":"TRY","cardToken":"tok_ok"}' | jq -r .id)

curl -s -XPOST localhost:3000/payments/$ID/authorize -H 'Idempotency-Key: demo-0002'
curl -s -XPOST localhost:3000/payments/$ID/capture   -H 'Idempotency-Key: demo-0003' -H 'content-type: application/json' -d '{}'
curl -s -XPOST localhost:3000/payments/$ID/capture   -H 'Idempotency-Key: demo-0003' -H 'content-type: application/json' -d '{}' -i | grep -i idempotent   # replay, PSP untouched
curl -s localhost:3000/payments/$ID | jq '{status, attempts, events}'

# simulate an outage: TRY traffic fails over to stripesim
curl -s -XPUT localhost:3000/psps/iyzisim/mode -H 'content-type: application/json' -d '{"mode":"down"}'
```

Amounts are integers in minor units (`12500` = 125.00 TRY). Local development without Docker for the app itself:
`docker compose up db redis -d`, export the variables from `.env.example` into your shell, then `npm i && npm run migrate && npm run dev`.

## API overview

| Method   | Path                                               | Notes                                                      |
| -------- | -------------------------------------------------- | ---------------------------------------------------------- |
| POST     | `/payments`                                        | create (`Idempotency-Key` required)                        |
| POST     | `/payments/:id/authorize` · `/capture` · `/refund` | `capture`/`refund` accept an optional `{ "amount": n }`    |
| GET      | `/payments`, `/payments/:id`                       | detail includes PSP attempts and the outbox event timeline |
| POST/GET | `/webhook-endpoints`                               | signing secret returned once on creation                   |
| GET      | `/webhook-deliveries?status=dead`                  | delivery log / dead-letter queue                           |
| POST     | `/webhook-deliveries/:id/retry`                    | replay a dead delivery                                     |
| GET      | `/stats`, `/psps` · PUT `/psps/:name/mode`         | pipeline health, breaker state, outage simulation          |

Errors share one shape: `{ "error": { "code", "message", "details" } }` — `409 INVALID_TRANSITION`, `402 PSP_DECLINED`,
`503 PSP_UNAVAILABLE` (+`Retry-After`, safe to retry with the same key), `422 IDEMPOTENCY_KEY_REUSED`.

### Verifying a webhook

```ts
// header: x-payflow-signature: t=1765000000,v1=<hex>
const expected = hmacSha256(secret, `${t}.${rawBody}`); // constant-time compare, reject |now - t| > 5 min
```

Deliveries are **at-least-once** and **unordered**: de-duplicate on `id` (`evt_<n>`), order by `data.payment.version`.

## Tests

```bash
npm run test:unit      # 42 tests, domain coverage 100% statements / 97.5% branches
npm test               # + 31 integration tests: Testcontainers starts PostgreSQL 16 and Redis 7 (Docker required)
```

Highlights: parallel captures/refunds can never over-capture or double-charge; 6 concurrent relays publish 300 events exactly once;
Redis down during relay → deliveries survive and the sweeper recovers; failing endpoint → retries → DLQ → replay; a 60-payment burst
delivers every event (regression test for a real race found while running the stack — see ADR 0001).

## Screenshots

|                                                                   |                                                          |
| ----------------------------------------------------------------- | -------------------------------------------------------- |
| ![failover](docs/screenshots/02-failover-and-circuit-breaker.png) | ![dlq](docs/screenshots/04-webhook-dlq-replay.png)       |
| ![swagger](docs/screenshots/05-swagger-ui.png)                    | ![explain](docs/screenshots/06-explain-outbox-claim.png) |

## Project structure

```
src/domain/          payment state machine, PSP routing + circuit breaker, webhook signing/backoff (pure TS)
src/application/     PaymentService, PspRouter, OutboxRelay, WebhookDeliveryService, IdempotentExecutor, ports
src/infrastructure/  Kysely repositories + unit of work, mock PSPs, BullMQ queue, fetch sender
src/interface/http/  controllers, zod pipe, exception filter
migrations/          plain SQL (constraints, partial index, unique keys)
web/                 Next.js console
test/                unit + Testcontainers integration
docs/                ADRs, database.md (ER diagram, indexes, EXPLAIN), screenshots
```

## Engineering decisions

- [ADR 0001 — Transactional outbox instead of dual write](docs/adr/0001-transactional-outbox-over-dual-write.md)
- [ADR 0002 — Row lock across the PSP call + idempotency keys](docs/adr/0002-row-lock-across-psp-call-and-idempotency-keys.md)
- [ADR 0003 — Retry state in PostgreSQL, queue only schedules](docs/adr/0003-explicit-retry-state-instead-of-queue-retries.md)
- [Database design, indexes and EXPLAIN ANALYZE](docs/database.md)

## Deploying a live demo (free tiers, you create the accounts)

1. **Database:** create a Neon project, copy the connection string → `DATABASE_URL` (migrations run on container start).
2. **Redis:** create a free Upstash Redis, use its `rediss://` URL → `REDIS_URL`.
3. **API:** deploy the root `Dockerfile` to Render/Koyeb as a web service; env: `DATABASE_URL`, `REDIS_URL`, `CORS_ORIGIN=<web url>`, `DEMO_MODE=true`, `PORT=3000`.
4. **Console:** deploy `web/` to Vercel with `NEXT_PUBLIC_API_URL=<api url>`.
5. Register the receiver: `POST <api>/webhook-endpoints {"url":"<api>/demo/webhook-sink"}`.

## Roadmap

- Real PSP adapters (Stripe / iyzico) behind the existing `PspGateway` port; 3-D Secure state
- Merchant authentication and per-merchant endpoints/idempotency scope; SSRF allow-listing for webhook URLs
- `processing` state + reconciliation job to avoid holding a DB connection during PSP calls (ADR 0002)
- Outbox partitioning and retention, `LISTEN/NOTIFY` to cut relay latency, per-aggregate ordered delivery
- Ledger integration: post a journal entry in [ledger-core](https://github.com/nacikaratas/ledger-core) on capture/refund

## License

MIT

---

## 🇹🇷 Türkçe Özet

**payflow**, ödeme orkestrasyonu yapan bir backend'dir: ödeme durum makinesi (`created → authorized → captured → refunded / failed`),
birden fazla (sahte) PSP arasında yönlendirme ve failover, devre kesici (circuit breaker), `Idempotency-Key` ile tekrar-güvenli API,
**Transactional Outbox** deseni ile "en az bir kez" teslimat ve HMAC imzalı webhook'lar (exponential backoff, dead-letter queue, replay).
Aynı ödeme üzerinde eşzamanlı istekler satır kilidi (`FOR UPDATE`) ile sıralanır; outbox worker'ları `FOR UPDATE SKIP LOCKED` ile birbirini
beklemeden çalışır. Para kuralları PostgreSQL `CHECK` kısıtlarıyla veritabanı seviyesinde de korunur.
Çalıştırmak için: `docker compose up --build` → konsol `http://localhost:3001`, Swagger `http://localhost:3000/docs`.
73 test (42 unit + 31 Testcontainers entegrasyon) geçer.
