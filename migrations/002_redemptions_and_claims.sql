-- A redemption turns a quote into an order. At most one live redemption per
-- quote, so a client retry gets the same one back. An expired one stays as
-- history and the quote can be redeemed again.
CREATE TABLE redemptions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id       uuid        NOT NULL REFERENCES quotes (id),
  status         text        NOT NULL CHECK (status IN ('RESERVED', 'CONFIRMED', 'EXPIRED')),
  item_discount  bigint      NOT NULL,
  order_discount bigint      NOT NULL,
  final_total    bigint      NOT NULL CHECK (final_total >= 0),
  lines          jsonb       NOT NULL,
  trace          jsonb       NOT NULL,
  denied         text[]      NOT NULL DEFAULT '{}', -- limited rules the quote applied but the customer had used
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at     timestamptz NOT NULL,
  confirmed_at   timestamptz
);

CREATE UNIQUE INDEX redemptions_one_live_per_quote ON redemptions (quote_id) WHERE status <> 'EXPIRED';

-- Once-per-30-days claims. A claim is live while it is CONFIRMED and less than
-- 30 days old, or RESERVED and not yet expired. Expiry is lazy: a stale row
-- simply stops counting, nothing has to sweep it.
CREATE TABLE claims (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   text        NOT NULL,
  rule_id       text        NOT NULL,
  quote_id      uuid        NOT NULL REFERENCES quotes (id),
  redemption_id uuid        NOT NULL REFERENCES redemptions (id),
  status        text        NOT NULL CHECK (status IN ('RESERVED', 'CONFIRMED', 'EXPIRED')),
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at    timestamptz NOT NULL
);

CREATE INDEX claims_by_customer_rule ON claims (customer_id, rule_id, created_at DESC);
CREATE INDEX claims_by_redemption ON claims (redemption_id);
