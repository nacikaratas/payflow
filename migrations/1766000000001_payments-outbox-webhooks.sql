-- Up Migration

CREATE TABLE payments (
  id              uuid PRIMARY KEY,
  amount          bigint      NOT NULL CHECK (amount > 0),
  currency        char(3)     NOT NULL CHECK (currency = upper(currency)),
  status          text        NOT NULL CHECK (status IN ('created','authorized','captured','refunded','failed')),
  card_token      text        NOT NULL,
  order_ref       text,
  psp             text,
  psp_reference   text,
  captured_amount bigint      NOT NULL DEFAULT 0,
  refunded_amount bigint      NOT NULL DEFAULT 0,
  failure_code    text,
  failure_message text,
  version         integer     NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  -- money invariants live in the database too, not only in the domain layer
  CONSTRAINT payments_capture_within_authorization CHECK (captured_amount BETWEEN 0 AND amount),
  CONSTRAINT payments_refund_within_capture        CHECK (refunded_amount BETWEEN 0 AND captured_amount),
  CONSTRAINT payments_failed_has_reason            CHECK (status <> 'failed' OR failure_code IS NOT NULL),
  CONSTRAINT payments_captured_has_psp             CHECK (status NOT IN ('authorized','captured','refunded') OR psp_reference IS NOT NULL)
);
CREATE INDEX payments_created_at_idx ON payments (created_at DESC);
CREATE INDEX payments_order_ref_idx ON payments (order_ref) WHERE order_ref IS NOT NULL;

-- Every PSP call is recorded: the routing / failover trail for a payment.
CREATE TABLE psp_attempts (
  id          bigserial PRIMARY KEY,
  payment_id  uuid        NOT NULL REFERENCES payments (id),
  psp         text        NOT NULL,
  operation   text        NOT NULL CHECK (operation IN ('authorize','capture','refund')),
  outcome     text        NOT NULL CHECK (outcome IN ('approved','declined','unavailable','skipped_breaker_open')),
  detail      text,
  latency_ms  integer     NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX psp_attempts_payment_idx ON psp_attempts (payment_id, id);

-- Idempotency: one row per (scope, key). `request_hash` detects a reused key with a different body.
CREATE TABLE idempotency_keys (
  scope           text        NOT NULL,
  key             text        NOT NULL,
  request_hash    text        NOT NULL,
  state           text        NOT NULL CHECK (state IN ('in_progress','completed')),
  response_status integer,
  response_body   jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key),
  CONSTRAINT idempotency_completed_has_response CHECK (state <> 'completed' OR response_status IS NOT NULL)
);

-- Transactional outbox: written in the SAME transaction as the state change it describes.
CREATE TABLE outbox (
  id           bigserial PRIMARY KEY,
  aggregate_id uuid        NOT NULL,
  type         text        NOT NULL,
  payload      jsonb       NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
-- Partial index: it only contains the unpublished tail, so the relay's poll stays O(batch) forever.
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;
CREATE INDEX outbox_aggregate_idx ON outbox (aggregate_id, id);

CREATE TABLE webhook_endpoints (
  id         uuid PRIMARY KEY,
  url        text        NOT NULL CHECK (url ~ '^https?://'),
  secret     text        NOT NULL,
  active     boolean     NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE webhook_deliveries (
  id              bigserial PRIMARY KEY,
  outbox_id       bigint      NOT NULL REFERENCES outbox (id),
  endpoint_id     uuid        NOT NULL REFERENCES webhook_endpoints (id),
  status          text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','dead')),
  attempts        integer     NOT NULL DEFAULT 0,
  replays         integer     NOT NULL DEFAULT 0,
  last_status     integer,
  last_error      text,
  next_attempt_at timestamptz,
  delivered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- a re-run of the relay after a crash can never create a second delivery for the same event
  CONSTRAINT webhook_deliveries_event_endpoint_key UNIQUE (outbox_id, endpoint_id)
);
CREATE INDEX webhook_deliveries_status_idx ON webhook_deliveries (status, id DESC);

-- Down Migration

DROP TABLE webhook_deliveries, webhook_endpoints, outbox, idempotency_keys, psp_attempts, payments;
