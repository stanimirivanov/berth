-- Local managed bucket recovery preserves the original approval and cutoff.
BEGIN;

ALTER TABLE berth_bucket.operation
  ADD COLUMN retry_verified_at timestamptz,
  ADD COLUMN retry_closed_at timestamptz;
ALTER TABLE berth_bucket.request ADD COLUMN resolved_at timestamptz;
DROP INDEX berth_bucket.request_operation_idx1;
CREATE UNIQUE INDEX berth_bucket_one_unresolved_create ON berth_bucket.request (operation)
  WHERE action = 'create' AND charged_at IS NULL AND resolved_at IS NULL;

DROP INDEX berth_bucket.berth_bucket_tenancy_slot;
CREATE UNIQUE INDEX berth_bucket_tenancy_slot ON berth_bucket.operation (tenancy)
  WHERE state IN ('queued', 'waiting', 'creating', 'created', 'uncertain')
    AND retry_verified_at IS NULL AND retry_closed_at IS NULL;

DROP INDEX berth_bucket.berth_bucket_managed_name;
CREATE UNIQUE INDEX berth_bucket_managed_name ON berth_bucket.operation (tenancy, name)
  WHERE removed_at IS NULL AND retry_closed_at IS NULL
    AND state IN ('queued', 'waiting', 'creating', 'created', 'uncertain', 'succeeded');

CREATE TABLE berth_bucket.retry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation uuid NOT NULL REFERENCES berth_bucket.operation (id),
  session uuid NOT NULL,
  scope text NOT NULL CHECK (scope IN ('original-window', 'after-expiry')),
  source uuid NOT NULL REFERENCES berth_bucket.request (id),
  started_at timestamptz NOT NULL,
  deadline timestamptz NOT NULL CHECK (deadline > started_at),
  observed_at timestamptz,
  proof jsonb,
  proposal_at timestamptz,
  approve_by timestamptz,
  creation_cutoff timestamptz,
  expires_at timestamptz,
  approved_at timestamptz,
  phase text CHECK (phase IN ('queued', 'creating', 'created', 'uncertain', 'succeeded', 'stopped')),
  evidence_key text,
  headroom jsonb,
  UNIQUE (operation, session),
  CHECK ((observed_at IS NULL) = (proof IS NULL)),
  CHECK (approved_at IS NULL OR scope = 'after-expiry')
);
CREATE INDEX berth_bucket_retry_status ON berth_bucket.retry (operation, started_at DESC);
ALTER TABLE berth_bucket.request ADD COLUMN retry uuid REFERENCES berth_bucket.retry (id);
COMMIT;
