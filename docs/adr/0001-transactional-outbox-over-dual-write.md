# ADR 0001 — Transactional outbox instead of publishing from the request handler

**Status:** accepted

## Context
A state change (`captured`) must produce a webhook. The naive code does `UPDATE payments …; queue.add(…)`.
Those are two systems; any crash or failure between them loses the event (state changed, no webhook) or
sends a lie (webhook sent, transaction rolled back). Distributed transactions across PostgreSQL and Redis are not an option.

## Decision
The event is an ordinary row in `outbox`, inserted **in the same transaction** as the state change.
A relay process later moves it to the delivery queue:

1. claim a batch with `FOR UPDATE SKIP LOCKED`
2. fan out into `webhook_deliveries` (`UNIQUE (outbox_id, endpoint_id)`), mark the events published, **commit**
3. enqueue a BullMQ job per delivery (deterministic job id)

A sweeper (`requeueStalled`) re-enqueues `pending` deliveries that are overdue, covering a crash between steps 2 and 3
and a flushed Redis.

## Consequences
* **At-least-once** delivery. Receivers de-duplicate with the stable `evt_<id>` header/body field.
* **No ordering guarantee** across events (parallel workers). Every payload carries the aggregate `version`; receivers order by it.
* Step 3 happens after the commit on purpose. The first implementation enqueued *inside* the transaction; a fast worker then
  looked for a delivery row that was not visible yet and dropped the job (found by running the real stack, fixed in
  `fix(relay)`; guarded by the 60-payment burst test).
* Latency is the poll interval (500 ms default). `LISTEN/NOTIFY` could cut it; not needed for this scope.
* Rejected: Debezium/CDC (operational weight for a single service), publishing from the handler (the bug above).
