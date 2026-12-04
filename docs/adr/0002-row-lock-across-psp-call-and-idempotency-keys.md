# ADR 0002 — Row lock across the PSP call, plus client-supplied idempotency keys

**Status:** accepted

## Context
Money-moving operations must be safe against (a) a client retrying after a timeout and (b) two clients, or a
double-click, acting on the same payment concurrently. The PSP call is slow, outside our transaction, and not undoable.

## Decision
* **Per-payment row lock.** `authorize/capture/refund` run in a transaction that starts with `SELECT … FOR UPDATE`
  on the payment and stays open across the PSP call. Concurrent requests queue on that row, then see the new state
  and fail with `409 INVALID_TRANSITION` — they never reach the PSP.
  Test: 20 parallel captures → 1×200, 19×409, one PSP call, one event.
* **`Idempotency-Key` header** on every mutating endpoint. `(scope, key)` is claimed with `INSERT … ON CONFLICT DO NOTHING`
  *outside* the business transaction. Same key + same body → stored response is replayed (`Idempotent-Replayed: true`).
  Same key + different body → `422`. Concurrent duplicate → `409 IDEMPOTENCY_IN_PROGRESS`. A crashed holder is taken over after a TTL.
  Only successes are stored; a failure (e.g. PSP outage) releases the key so the retry actually retries.
* **PSP-side idempotency.** We pass `paymentId:operation[:n]` as the PSP's own idempotency key, so a retry after
  we crashed mid-call returns the PSP's first answer instead of charging twice.
* **Failover only on technical errors**, never on declines, and never for capture/refund (they must hit the PSP
  that holds the authorization). A circuit breaker per PSP avoids hammering an outage.

## Consequences
* A DB connection is held for the duration of a PSP call (bounded by `PSP_TIMEOUT_MS`, default 3 s). With a pool of 20 the ceiling is
  roughly `20 / avg PSP latency` concurrent money operations. Acceptable here; the alternative (a `processing` state + reconciliation job)
  gives more throughput at the cost of a recovery path for payments stuck in `processing`.
* Rejected: optimistic locking only (two requests would both call the PSP before one loses), `SERIALIZABLE` (retries would repeat the PSP call).
