-- Local owner verification keeps dated reads independent of provisioning and teardown.
BEGIN;
ALTER TABLE berth_bucket.operation ADD COLUMN verification_resolved_at timestamptz;

DROP INDEX berth_bucket.berth_bucket_tenancy_slot;
CREATE UNIQUE INDEX berth_bucket_tenancy_slot ON berth_bucket.operation (tenancy)
  WHERE state IN ('queued', 'waiting', 'creating', 'created', 'uncertain')
    AND retry_verified_at IS NULL AND retry_closed_at IS NULL
    AND verification_resolved_at IS NULL;

CREATE TABLE berth_bucket.verification (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation uuid NOT NULL REFERENCES berth_bucket.operation (id),
  started_at timestamptz NOT NULL,
  deadline timestamptz NOT NULL CHECK (deadline > started_at),
  settled_at timestamptz CHECK (settled_at >= started_at),
  -- The provider observation may have only millisecond precision.
  observed_at timestamptz CHECK (observed_at >= date_trunc('milliseconds', started_at) AND observed_at < deadline),
  provider_id text,
  resolved_uncertainty boolean NOT NULL DEFAULT false,
  result text CHECK (result IN (
    'verified-present', 'verification-unavailable', 'verification-inconclusive',
    'verification-mismatch', 'verification-stale'
  )),
  CHECK ((settled_at IS NULL) = (result IS NULL)),
  CHECK ((provider_id IS NOT NULL) = (result IS NOT DISTINCT FROM 'verified-present')),
  CHECK ((observed_at IS NOT NULL) = (provider_id IS NOT NULL)),
  CHECK (NOT resolved_uncertainty OR provider_id IS NOT NULL)
);
CREATE INDEX berth_bucket_verification_latest ON berth_bucket.verification (operation, started_at DESC, id DESC);
CREATE INDEX berth_bucket_verification_presence ON berth_bucket.verification (operation, observed_at DESC)
  WHERE provider_id IS NOT NULL;
COMMIT;
