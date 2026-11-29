-- Extend the local M05 fixture ledger while keeping every existing approval deadline.
BEGIN;

ALTER TABLE berth_bucket.plan ADD COLUMN execution_expires_at timestamptz;
UPDATE berth_bucket.plan SET execution_expires_at = expires_at;
ALTER TABLE berth_bucket.plan
  ALTER COLUMN execution_expires_at SET NOT NULL,
  ADD CHECK (execution_expires_at > reviewed_at);

ALTER TABLE berth_bucket.operation
  DROP CONSTRAINT operation_state_check,
  ADD CHECK (state IN (
    'queued', 'waiting', 'creating', 'created', 'succeeded', 'failed',
    'uncertain', 'expired', 'changed', 'cancelled'
  )),
  ADD COLUMN next_check_at timestamptz,
  ADD COLUMN evidence_checks integer NOT NULL DEFAULT 0 CHECK (evidence_checks BETWEEN 0 AND 30),
  ADD CHECK ((next_check_at IS NOT NULL) = (state = 'waiting'));

DROP INDEX berth_bucket.berth_bucket_tenancy_slot;
CREATE UNIQUE INDEX berth_bucket_tenancy_slot ON berth_bucket.operation (tenancy)
  WHERE state IN ('queued', 'waiting', 'creating', 'created', 'uncertain');
DROP INDEX berth_bucket.berth_bucket_managed_name;
CREATE UNIQUE INDEX berth_bucket_managed_name ON berth_bucket.operation (tenancy, name)
  WHERE removed_at IS NULL AND state IN ('queued', 'waiting', 'creating', 'created', 'uncertain', 'succeeded');

COMMIT;
