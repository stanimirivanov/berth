-- Local M05 workflow ledger. Install on disposable PostgreSQL for fixture verification.
BEGIN;
CREATE SCHEMA berth_bucket;
REVOKE ALL ON SCHEMA berth_bucket FROM PUBLIC;

CREATE TABLE berth_bucket.plan (
  id uuid PRIMARY KEY,
  tenancy text NOT NULL,
  namespace text NOT NULL,
  region text NOT NULL,
  compartment text NOT NULL,
  name text NOT NULL CHECK (name NOT IN ('.', '..')),
  reviewed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > reviewed_at),
  evidence jsonb NOT NULL,
  reviewed_activity jsonb NOT NULL,
  access text NOT NULL DEFAULT 'private' CHECK (access = 'private'),
  tier text NOT NULL DEFAULT 'Standard' CHECK (tier = 'Standard'),
  normal_limit integer NOT NULL DEFAULT 160 CHECK (normal_limit = 160),
  cleanup_limit integer NOT NULL DEFAULT 40 CHECK (cleanup_limit = 40),
  UNIQUE (id, tenancy, name)
);

CREATE TABLE berth_bucket.operation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  plan uuid NOT NULL UNIQUE,
  tenancy text NOT NULL,
  name text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'creating', 'created', 'succeeded', 'failed', 'uncertain')),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease uuid,
  lease_until timestamptz,
  provider_id text UNIQUE,
  verified_at timestamptz,
  removed_at timestamptz,
  removal jsonb,
  FOREIGN KEY (plan, tenancy, name) REFERENCES berth_bucket.plan (id, tenancy, name),
  CHECK ((lease IS NULL) = (lease_until IS NULL)),
  CHECK ((verified_at IS NOT NULL) = (state = 'succeeded')),
  CHECK (state NOT IN ('created', 'succeeded') OR provider_id IS NOT NULL),
  CHECK ((removal IS NULL) = (removed_at IS NULL)),
  CHECK (removed_at IS NULL OR removed_at > verified_at)
);

CREATE INDEX berth_bucket_history ON berth_bucket.operation (tenancy, approved_at DESC, id DESC);
CREATE UNIQUE INDEX berth_bucket_tenancy_slot ON berth_bucket.operation (tenancy)
  WHERE state IN ('queued', 'creating', 'created', 'uncertain');
CREATE UNIQUE INDEX berth_bucket_managed_name ON berth_bucket.operation (tenancy, name)
  WHERE removed_at IS NULL AND state <> 'failed';

CREATE TABLE berth_bucket.delivery (
  tenancy text NOT NULL,
  id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenancy, id)
);

CREATE TABLE berth_bucket.request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation uuid NOT NULL REFERENCES berth_bucket.operation (id),
  lease uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('create', 'get')),
  dispatched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  charged_at timestamptz CHECK (charged_at >= dispatched_at),
  observation jsonb,
  CHECK ((charged_at IS NULL) = (observation IS NULL))
);
CREATE INDEX ON berth_bucket.request (operation);
CREATE UNIQUE INDEX ON berth_bucket.request (operation) WHERE action = 'create';
COMMIT;
