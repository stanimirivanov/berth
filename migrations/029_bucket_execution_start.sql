-- Persist the optional start on the approved plan. Older approvals retain their original windows.
BEGIN;

ALTER TABLE berth_bucket.plan
  ADD COLUMN execution_starts_at timestamptz,
  ADD CHECK (
    execution_starts_at IS NULL OR (
      execution_starts_at > reviewed_at
      AND execution_starts_at >= expires_at
      AND execution_starts_at < execution_expires_at
    )
  );

-- Use the database-assigned approval timestamp even if the INSERT crosses the
-- cutoff after checking the plan. A missed window leaves no operation receipt.
CREATE FUNCTION berth_bucket.reject_late_scheduled_approval()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (
    SELECT FROM berth_bucket.plan
    WHERE id = NEW.plan AND execution_starts_at <= NEW.approved_at
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION berth_bucket.reject_late_scheduled_approval() FROM PUBLIC;

CREATE TRIGGER reject_late_scheduled_approval
  BEFORE INSERT ON berth_bucket.operation
  FOR EACH ROW EXECUTE FUNCTION berth_bucket.reject_late_scheduled_approval();

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'berth_bucket_writer') THEN
    GRANT INSERT (execution_starts_at) ON berth_bucket.plan TO berth_bucket_writer;
  END IF;
END $$;

COMMIT;
