-- Local OCI bucket name refresh workflow and start request replay.
-- Apply local opt-in grants separately. The managed migration 023 roles keep their existing grants.
BEGIN;
CREATE TABLE berth_bucket.name_refresh (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ordinal bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  tenancy text NOT NULL,
  region text NOT NULL,
  namespace text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('standard', 'diagnostic')),
  accepted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > accepted_at),
  period_start timestamptz NOT NULL,
  phase text NOT NULL DEFAULT 'pending' CHECK (phase IN ('pending', 'complete', 'incomplete')),
  observed_at timestamptz,
  gap text,
  required integer CHECK (required > 0),
  compartments text[],
  covered integer NOT NULL DEFAULT 0 CHECK (covered BETWEEN 0 AND 7),
  names jsonb,
  CHECK (cardinality(compartments) BETWEEN 1 AND 7),
  CHECK (compartments IS NULL OR (required IS NOT NULL AND cardinality(compartments) = required)),
  CHECK ((phase = 'incomplete') = (gap IS NOT NULL)),
  CHECK (names IS NULL OR jsonb_typeof(names) = 'array'),
  UNIQUE (tenancy, region, namespace, id)
);
CREATE UNIQUE INDEX name_refresh_active_scope ON berth_bucket.name_refresh (tenancy, region, namespace)
  WHERE phase = 'pending';
CREATE INDEX name_refresh_latest ON berth_bucket.name_refresh (tenancy, region, namespace, ordinal DESC);

CREATE TABLE berth_bucket.name_refresh_start (
  tenancy text NOT NULL,
  region text NOT NULL,
  namespace text NOT NULL,
  request_id text NOT NULL,
  attempt uuid,
  reason text,
  PRIMARY KEY (tenancy, region, namespace, request_id),
  FOREIGN KEY (tenancy, region, namespace, attempt)
    REFERENCES berth_bucket.name_refresh (tenancy, region, namespace, id),
  CHECK ((attempt IS NULL) <> (reason IS NULL))
);
CREATE TABLE berth_bucket.name_refresh_diagnostic (
  tenancy text NOT NULL,
  period_start timestamptz NOT NULL,
  attempt uuid NOT NULL UNIQUE REFERENCES berth_bucket.name_refresh (id),
  PRIMARY KEY (tenancy, period_start)
);

CREATE TABLE berth_bucket.name_refresh_delivery (
  tenancy text NOT NULL,
  id text NOT NULL,
  PRIMARY KEY (tenancy, id)
);

CREATE TABLE berth_bucket.name_refresh_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt uuid NOT NULL REFERENCES berth_bucket.name_refresh (id),
  step integer NOT NULL CHECK (step BETWEEN 0 AND 7),
  compartment text,
  dispatched_at timestamptz NOT NULL,
  deadline timestamptz NOT NULL CHECK (deadline > dispatched_at),
  settled_at timestamptz CHECK (settled_at >= dispatched_at),
  charged_at timestamptz CHECK (charged_at >= dispatched_at),
  receipt jsonb,
  CHECK ((step = 0) = (compartment IS NULL)),
  UNIQUE (attempt, step)
);
CREATE UNIQUE INDEX name_refresh_in_flight ON berth_bucket.name_refresh_request (attempt)
  WHERE settled_at IS NULL;
COMMIT;
