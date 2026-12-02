-- The managed ledger publishes only an opaque revision. Credentials remain in Setup D1.
BEGIN;
CREATE ROLE berth_setup_target NOLOGIN NOINHERIT;
GRANT USAGE ON SCHEMA berth_bucket TO neondb_owner;
GRANT SELECT ON berth_bucket.plan, berth_bucket.operation, berth_bucket.request,
  berth_bucket.retry, berth_bucket.teardown, berth_bucket.teardown_request TO neondb_owner;
SET LOCAL ROLE neondb_owner;
CREATE SCHEMA berth_setup_control;
REVOKE ALL ON SCHEMA berth_setup_control FROM PUBLIC;

CREATE TABLE berth_setup_control.ledger (
  singleton boolean PRIMARY KEY CHECK (singleton),
  id uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO berth_setup_control.ledger(singleton) VALUES (true);

CREATE TABLE berth_setup_control.revision (
  tenancy text NOT NULL CHECK (tenancy ~ '^ocid1\.tenancy\.oc1\.\.[A-Za-z0-9]{1,128}$'),
  provider text NOT NULL CHECK (provider IN ('neon', 'oci')),
  revision uuid NOT NULL,
  PRIMARY KEY (tenancy, provider)
);

-- Bind the control plane to the original database and managed tenancy, independent of its URL.
CREATE FUNCTION berth_setup_control.authority(p_tenancy text)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT encode(sha256(convert_to(id::text || ':' || p_tenancy, 'UTF8')), 'hex')
  FROM berth_setup_control.ledger WHERE singleton
$$;

CREATE FUNCTION berth_setup_control.active_revision(p_tenancy text, p_provider text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('authority', berth_setup_control.authority(p_tenancy), 'revision', (
    SELECT revision FROM berth_setup_control.revision WHERE (tenancy, provider) = (p_tenancy, p_provider)
  ))
$$;

-- Classify possible provider writes independently of a lease, cutoff or request billing.
CREATE FUNCTION berth_setup_control.blocker(p_tenancy text)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT FROM berth_bucket.operation o WHERE o.tenancy = p_tenancy AND o.state = 'uncertain'
      AND o.retry_closed_at IS NULL AND o.retry_verified_at IS NULL
      AND o.verification_resolved_at IS NULL AND o.removed_at IS NULL
      AND NOT (o.provider_id IS NULL AND EXISTS (
        -- One terminal absence proof settles the latest dispatch even if another Retry is still available.
        SELECT FROM (
          SELECT q.id, q.resolved_at FROM berth_bucket.request q
          WHERE q.operation = o.id AND q.action = 'create'
          ORDER BY q.dispatched_at DESC, q.id DESC LIMIT 1
        ) latest JOIN berth_bucket.retry a ON a.source = latest.id AND a.operation = o.id
        WHERE latest.resolved_at IS NOT NULL AND a.proof->>'kind' = 'create-cannot-complete'
          AND a.proof->>'dispatch' = latest.id::text
      ))
  ) OR EXISTS (
    SELECT FROM berth_bucket.request q JOIN berth_bucket.operation o ON o.id = q.operation
    WHERE o.tenancy = p_tenancy AND q.action = 'create' AND q.charged_at IS NULL AND q.resolved_at IS NULL
  ) OR EXISTS (
    SELECT FROM berth_bucket.teardown t JOIN berth_bucket.operation o ON o.id = t.provisioning
    WHERE o.tenancy = p_tenancy AND o.removed_at IS NULL AND t.owner_removed_at IS NULL
      AND (t.state = 'removal-unconfirmed' OR EXISTS (
        SELECT FROM berth_bucket.teardown_request q WHERE q.teardown = t.id AND q.step = 5 AND q.charged_at IS NULL
      ))
  ) THEN RETURN 'unresolved-write'; END IF;

  IF EXISTS (
    SELECT FROM berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan
    WHERE o.tenancy = p_tenancy AND (o.state IN ('creating', 'created')
      OR (o.state IN ('queued', 'waiting') AND p.execution_expires_at > clock_timestamp()))
  ) OR EXISTS (
    SELECT FROM berth_bucket.retry a JOIN berth_bucket.operation o ON o.id = a.operation
    WHERE o.tenancy = p_tenancy AND (a.phase IN ('creating', 'created')
      OR (a.phase = 'queued' AND a.creation_cutoff > clock_timestamp()))
  ) OR EXISTS (
    SELECT FROM berth_bucket.teardown t JOIN berth_bucket.operation o ON o.id = t.provisioning
    WHERE o.tenancy = p_tenancy AND o.removed_at IS NULL AND t.owner_removed_at IS NULL
      AND (t.state IN ('deleting', 'verifying') OR
        (t.state IN ('queued', 'checking') AND t.execution_expires_at > clock_timestamp()))
  ) THEN RETURN 'active-operation'; END IF;

  -- A registered co-located trial remains the authoritative source for its possible writes.
  -- The existing source cutover requires independent legacy dispatch paths to be stopped.
  IF EXISTS (
    SELECT FROM berth_request_activity.source WHERE tenancy = p_tenancy AND kind = 'local-trial'
  ) THEN
    IF EXISTS (
      SELECT FROM berth_ledger.requests q WHERE q.mutation AND q.outcome = 'unresolved'
        AND NOT EXISTS (
          SELECT FROM berth_request_activity.local_resolution r
          WHERE r.tenancy = p_tenancy AND r.not_dispatched
            AND r.id = 'legacy-request-' || berth_request_activity.legacy_identity(q.id::text)
        )
    ) THEN RETURN 'unresolved-write'; END IF;
    IF EXISTS (
      SELECT FROM berth_ledger.trials WHERE outcome IN ('active', 'needs-reconciliation') AND NOT retry_slot_released
    ) THEN RETURN 'active-operation'; END IF;
  END IF;
  -- A held or incomplete inventory cannot prove that independent callers are finished.
  IF NOT berth_request_activity.admission_open(p_tenancy)
    OR berth_request_activity.facts(p_tenancy, date_trunc('milliseconds', clock_timestamp())) IS NULL
  THEN RAISE EXCEPTION 'Retained operation state is unavailable'; END IF;

  -- Imported journals do not encode the operation kind. Keep possible sends fenced until reconciled.
  IF EXISTS (
    SELECT FROM berth_request_activity.dispatch d
    JOIN berth_request_activity.source s ON (s.tenancy, s.id) = (d.tenancy, d.source)
    WHERE d.tenancy = p_tenancy AND s.kind = 'retained' AND d.charged_at IS NULL AND NOT d.not_dispatched
  ) THEN RETURN 'unresolved-write'; END IF;
  IF EXISTS (
    SELECT FROM berth_request_activity.reserve r
    JOIN berth_request_activity.source s ON (s.tenancy, s.id) = (r.tenancy, r.source)
    WHERE r.tenancy = p_tenancy AND s.kind = 'retained'
  ) THEN RETURN 'active-operation'; END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION berth_setup_control.activate(
  p_tenancy text, p_provider text, p_previous uuid, p_revision uuid, p_authority text
)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
DECLARE prior uuid;
DECLARE reason text;
BEGIN
  IF p_tenancy IS NULL OR p_tenancy !~ '^ocid1\.tenancy\.oc1\.\.[A-Za-z0-9]{1,128}$'
     OR p_provider IS NULL OR p_provider NOT IN ('neon', 'oci') OR p_revision IS NULL
  THEN RAISE EXCEPTION 'Invalid Setup revision'; END IF;
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy) THEN
    RETURN 'setup-changed';
  END IF;
  SELECT revision INTO prior FROM berth_setup_control.revision
  WHERE (tenancy, provider) = (p_tenancy, p_provider);
  IF prior = p_revision THEN RETURN 'activated'; END IF;
  IF prior IS DISTINCT FROM p_previous THEN RETURN 'setup-changed'; END IF;
  reason := berth_setup_control.blocker(p_tenancy);
  IF reason IS NOT NULL THEN RETURN reason; END IF;
  INSERT INTO berth_setup_control.revision(tenancy, provider, revision)
  VALUES (p_tenancy, p_provider, p_revision)
  ON CONFLICT (tenancy, provider) DO UPDATE SET revision = EXCLUDED.revision;
  RETURN 'activated';
END $$;

-- The legacy managed host has fixed bindings. Hold new provisioning approvals after a switch.
-- Retained operations, Retry and teardown still use their original bindings.
CREATE FUNCTION berth_setup_control.hold_old_provisioning()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM berth_request_activity.lock_tenancy(NEW.tenancy);
  IF EXISTS (SELECT FROM berth_setup_control.revision WHERE tenancy = NEW.tenancy) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA berth_setup_control FROM PUBLIC;
GRANT USAGE ON SCHEMA berth_setup_control TO berth_setup_target;
GRANT EXECUTE ON FUNCTION berth_setup_control.active_revision(text,text),
  berth_setup_control.activate(text,text,uuid,uuid,text) TO berth_setup_target;
RESET ROLE;
CREATE TRIGGER berth_setup_hold_old_provisioning BEFORE INSERT ON berth_bucket.operation
  FOR EACH ROW EXECUTE FUNCTION berth_setup_control.hold_old_provisioning();
COMMIT;
