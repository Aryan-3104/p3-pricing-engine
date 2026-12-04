-- Rule sets are immutable: a change is a new version, never an update.
CREATE TABLE rule_sets (
  version    integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rules      jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION rule_sets_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rule_sets rows are immutable; publish a new version instead';
END
$$;

CREATE TRIGGER rule_sets_immutable
  BEFORE UPDATE OR DELETE ON rule_sets
  FOR EACH ROW EXECUTE FUNCTION rule_sets_immutable();

-- Exactly one row: the version new quotes are priced under. NULL until the first publish.
CREATE TABLE active_version (
  id           boolean PRIMARY KEY DEFAULT true CHECK (id),
  version      integer REFERENCES rule_sets (version),
  published_at timestamptz
);

INSERT INTO active_version (id, version) VALUES (true, NULL);

-- A quote records the version it was priced under and everything needed to
-- replay it. Money is integer minor units.
CREATE TABLE quotes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version        integer     NOT NULL REFERENCES rule_sets (version),
  cart           jsonb       NOT NULL,
  context        jsonb       NOT NULL,
  subtotal       bigint      NOT NULL,
  item_discount  bigint      NOT NULL,
  order_discount bigint      NOT NULL,
  total          bigint      NOT NULL CHECK (total >= 0),
  lines          jsonb       NOT NULL,
  trace          jsonb       NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
