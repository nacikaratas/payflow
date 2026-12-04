# ADR 0003 — Retry state lives in PostgreSQL; the queue only schedules

**Status:** accepted

## Context
BullMQ can retry failed jobs with a backoff strategy. But then the attempt count, next-attempt time and the
"dead" decision live in Redis, which is not our system of record and can be flushed.

## Decision
A worker never throws for a failed delivery. After each HTTP attempt it records `attempts`, `last_status`, `last_error`
and `next_attempt_at` in `webhook_deliveries`, then either enqueues the **next attempt as a new delayed job**
(exponential backoff with jitter, capped) or, after `WEBHOOK_MAX_ATTEMPTS`, marks the delivery `dead` and adds it to a
dead-letter queue. `POST /webhook-deliveries/:id/retry` replays a dead delivery with a fresh budget (`replays + 1`
is part of the job id, so jobs from before the replay are ignored).

## Consequences
* The delivery log and DLQ are queryable with SQL and survive a Redis flush (the sweeper re-enqueues overdue `pending` rows).
* The retry policy is a pure function (`backoffDelayMs`) and the whole service is unit-tested with in-memory fakes, no Redis needed.
* HMAC signature `t=<unix>,v1=hmac_sha256("<t>.<body>")` is recomputed per attempt, so the timestamp is fresh and replays of captured requests are rejected by receivers.
* Cost: we re-implement a bit of what BullMQ offers natively. Worth it for observability and recoverability.
