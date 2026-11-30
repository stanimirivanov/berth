-- Exact-instance owner approvals use the matching provisioned bucket's cleanup capacity.
BEGIN;
CREATE TABLE berth_bucket.teardown (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provisioning uuid NOT NULL REFERENCES berth_bucket.operation (id),
  provider_id text NOT NULL,
  approved_at timestamptz CHECK (approved_at >= reviewed_at AND approved_at < approval_expires_at),
  reviewed_at timestamptz NOT NULL,
  approval_expires_at timestamptz NOT NULL CHECK (approval_expires_at > reviewed_at),
  execution_expires_at timestamptz NOT NULL CHECK (execution_expires_at > approval_expires_at),
  state text CHECK (state IN (
    'queued', 'checking', 'deleting', 'verifying', 'removed', 'objects-present',
    'versions-present', 'uploads-present', 'inspection-inconclusive', 'identity-changed',
    'provider-rejected', 'removal-unconfirmed', 'expired'
  )),
  changed_at timestamptz NOT NULL,
  lease uuid,
  lease_until timestamptz,
  revision text,
  owner_removed_at timestamptz CHECK (owner_removed_at >= approved_at),
  CHECK ((lease IS NULL) = (lease_until IS NULL)),
  CHECK ((state IS NULL) = (approved_at IS NULL))
);
CREATE INDEX ON berth_bucket.teardown (provisioning, approved_at DESC, id DESC);
CREATE TABLE berth_bucket.teardown_request (
  id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  teardown uuid NOT NULL REFERENCES berth_bucket.teardown (id),
  step integer NOT NULL CHECK (step BETWEEN 0 AND 6),
  dispatched_at timestamptz NOT NULL,
  charged_at timestamptz CHECK (charged_at >= dispatched_at),
  result text,
  provider_receipt jsonb CHECK (provider_receipt IS NULL OR (step IN (5, 6) AND charged_at IS NOT NULL)),
  PRIMARY KEY (teardown, step)
);
COMMIT;
