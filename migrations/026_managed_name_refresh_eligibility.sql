-- The managed owner status reuses the saved request and diagnostic admission checks.
BEGIN;
GRANT SELECT (id, dispatched_at) ON berth_bucket.teardown_request TO berth_bucket_reader;
GRANT SELECT (tenancy, period_start, attempt) ON berth_bucket.name_refresh_diagnostic TO berth_bucket_reader;
COMMIT;
