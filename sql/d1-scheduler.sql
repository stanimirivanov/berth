-- Add the dedicated scheduler after installing the disposable D1 fixture ledger.
BEGIN;

CREATE ROLE berth_d1_scheduler NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA berth_d1 TO berth_d1_scheduler;

-- Expose only the presence of independently admitted owner evidence. PostgreSQL
-- applies writes to this updatable projection under the same base-table locks.
CREATE VIEW berth_d1.schedule_operation AS
SELECT id, provisioning_id, account_id, name, opens_at, closes_at, authorized_at,
  request_limit, request_count, dispatch_id, outcome, reason, settled_at,
  acknowledged_at, ownership, emptiness, owner_evidence IS NOT NULL AS owner_removal_recorded
FROM berth_d1.operation;
REVOKE ALL ON berth_d1.schedule_operation FROM PUBLIC;
GRANT SELECT (id, provisioning_id, account_id, name, opens_at, closes_at, authorized_at,
  request_limit, request_count, dispatch_id, outcome, acknowledged_at, ownership, emptiness, owner_removal_recorded)
  ON berth_d1.schedule_operation TO berth_d1_scheduler;
GRANT UPDATE (dispatch_id, request_count, outcome, reason, settled_at, acknowledged_at, ownership)
  ON berth_d1.schedule_operation TO berth_d1_scheduler;
GRANT INSERT (operation_id, ordinal, kind, reserved_at)
  ON berth_d1.request TO berth_d1_scheduler;
GRANT INSERT (delivery_hash, operation_id, scheduled_at), SELECT (operation_id)
  ON berth_d1.schedule_receipt TO berth_d1_scheduler;

-- Settlement may record an ownership receipt once. Teardown uses its UUID,
-- and recovery and independent evidence rely on the first DELETE acknowledgment.
CREATE FUNCTION berth_d1.preserve_dispatch_evidence() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $function$
BEGIN
  IF (OLD.ownership IS NOT NULL AND NEW.ownership IS DISTINCT FROM OLD.ownership)
    OR (OLD.acknowledged_at IS NOT NULL AND NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at)
  THEN RAISE check_violation USING MESSAGE = 'D1 dispatch evidence cannot be replaced'; END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION berth_d1.preserve_dispatch_evidence() FROM PUBLIC;
CREATE TRIGGER preserve_dispatch_evidence
  BEFORE UPDATE OF ownership, acknowledged_at ON berth_d1.operation
  FOR EACH ROW EXECUTE FUNCTION berth_d1.preserve_dispatch_evidence();

COMMIT;
