-- Grant the managed logins access to the retained name refresh ledger.
BEGIN;
INSERT INTO berth_bucket.delivery (tenancy, id)
  SELECT tenancy, id FROM berth_bucket.name_refresh_delivery ON CONFLICT DO NOTHING;

GRANT SELECT ON berth_bucket.name_refresh, berth_bucket.name_refresh_request
  TO berth_bucket_reader, berth_bucket_writer;
GRANT SELECT ON berth_bucket.name_refresh_start, berth_bucket.name_refresh_diagnostic TO berth_bucket_writer;
GRANT INSERT (tenancy, region, namespace, mode, accepted_at, expires_at, period_start)
  ON berth_bucket.name_refresh TO berth_bucket_writer;
GRANT INSERT (tenancy, region, namespace, request_id, attempt, reason)
  ON berth_bucket.name_refresh_start TO berth_bucket_writer;
GRANT INSERT (attempt, step, compartment, dispatched_at, deadline)
  ON berth_bucket.name_refresh_request TO berth_bucket_writer;
GRANT INSERT (tenancy, period_start, attempt)
  ON berth_bucket.name_refresh_diagnostic TO berth_bucket_writer;
GRANT UPDATE (phase, observed_at, gap, required, compartments, covered, names) ON berth_bucket.name_refresh
  TO berth_bucket_writer;
GRANT UPDATE (settled_at, charged_at, receipt) ON berth_bucket.name_refresh_request TO berth_bucket_writer;
GRANT SELECT (id, tenancy, phase, period_start, expires_at) ON berth_bucket.name_refresh
  TO berth_bucket_settlement, berth_bucket_owner_evidence;
GRANT SELECT (attempt, settled_at, deadline) ON berth_bucket.name_refresh_request
  TO berth_bucket_settlement, berth_bucket_owner_evidence;
GRANT UPDATE (phase, gap, names) ON berth_bucket.name_refresh
  TO berth_bucket_settlement, berth_bucket_owner_evidence;
COMMIT;
