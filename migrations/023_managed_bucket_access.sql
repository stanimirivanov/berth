-- Review and verify locally before separately authorizing hosted role setup.
-- Roles begin without login or secrets. Activate each only in its own deployment.
BEGIN;
CREATE ROLE berth_bucket_reader NOLOGIN NOINHERIT;
CREATE ROLE berth_bucket_writer NOLOGIN NOINHERIT;
CREATE ROLE berth_bucket_settlement NOLOGIN NOINHERIT;
CREATE ROLE berth_bucket_owner_evidence NOLOGIN NOINHERIT;
CREATE ROLE berth_bucket_allowance_reader NOLOGIN NOINHERIT;
GRANT USAGE ON SCHEMA berth_bucket TO berth_bucket_reader, berth_bucket_writer,
  berth_bucket_settlement, berth_bucket_owner_evidence;
GRANT SELECT ON berth_bucket.plan, berth_bucket.operation TO
  berth_bucket_reader, berth_bucket_writer, berth_bucket_settlement, berth_bucket_owner_evidence;
GRANT SELECT ON berth_bucket.delivery, berth_bucket.request, berth_bucket.retry TO
  berth_bucket_reader, berth_bucket_writer;
GRANT SELECT ON berth_bucket.teardown TO berth_bucket_reader, berth_bucket_writer, berth_bucket_settlement;
GRANT SELECT ON berth_bucket.teardown_request TO berth_bucket_writer, berth_bucket_settlement;
GRANT SELECT (teardown, step, charged_at) ON berth_bucket.teardown_request TO berth_bucket_reader;
GRANT SELECT (id, provisioning, provider_id, approved_at, state, owner_removed_at)
  ON berth_bucket.teardown TO berth_bucket_owner_evidence;
GRANT SELECT ON berth_bucket.verification TO berth_bucket_reader, berth_bucket_writer;
GRANT SELECT (operation, observed_at, provider_id) ON berth_bucket.verification TO
  berth_bucket_owner_evidence, berth_bucket_settlement;
GRANT INSERT (id, tenancy, namespace, region, compartment, name, reviewed_at, expires_at,
  execution_expires_at, evidence, reviewed_activity) ON berth_bucket.plan TO berth_bucket_writer;
GRANT INSERT (plan, tenancy, name) ON berth_bucket.operation TO berth_bucket_writer;
GRANT INSERT (tenancy, id) ON berth_bucket.delivery TO berth_bucket_writer;
GRANT INSERT (operation, lease, action, retry, dispatched_at) ON berth_bucket.request TO berth_bucket_writer;
GRANT INSERT (operation, session, scope, source, started_at, deadline) ON berth_bucket.retry TO berth_bucket_writer;
GRANT INSERT (operation, started_at, deadline) ON berth_bucket.verification TO berth_bucket_writer;
GRANT INSERT (provisioning, provider_id, reviewed_at, approval_expires_at, execution_expires_at, changed_at)
  ON berth_bucket.teardown TO berth_bucket_writer;
GRANT INSERT (teardown, step, dispatched_at) ON berth_bucket.teardown_request TO berth_bucket_writer;
GRANT UPDATE (state, changed_at, lease, lease_until, provider_id, verified_at, next_check_at,
  evidence_checks, retry_verified_at, retry_closed_at, verification_resolved_at)
  ON berth_bucket.operation TO berth_bucket_writer;
GRANT UPDATE (charged_at, observation, resolved_at) ON berth_bucket.request TO berth_bucket_writer;
GRANT UPDATE (proof, observed_at, proposal_at, approve_by, creation_cutoff, expires_at,
  approved_at, phase, evidence_key, headroom) ON berth_bucket.retry TO berth_bucket_writer;
GRANT UPDATE (settled_at, observed_at, provider_id, result, resolved_uncertainty)
  ON berth_bucket.verification TO berth_bucket_writer;
GRANT UPDATE (state, approved_at, changed_at, lease, lease_until, revision)
  ON berth_bucket.teardown TO berth_bucket_writer;
GRANT UPDATE (state, changed_at, lease, lease_until, revision) ON berth_bucket.teardown TO berth_bucket_settlement;
GRANT UPDATE (charged_at, result, provider_receipt) ON berth_bucket.teardown_request TO
  berth_bucket_writer, berth_bucket_settlement;
GRANT UPDATE (owner_removed_at) ON berth_bucket.teardown TO berth_bucket_owner_evidence;
GRANT UPDATE (removed_at, removal) ON berth_bucket.operation TO berth_bucket_settlement, berth_bucket_owner_evidence;
GRANT USAGE ON SCHEMA berth_oci_allowances TO berth_bucket_allowance_reader;
GRANT EXECUTE ON FUNCTION berth_oci_allowances.storage_snapshot(text) TO berth_bucket_allowance_reader;
COMMIT;
