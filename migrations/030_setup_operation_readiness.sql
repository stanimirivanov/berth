-- Bind new provisioning reviews to the runtime confirmed for the current Setup selections.
BEGIN;
ALTER TABLE berth_bucket.plan ADD COLUMN setup_runtime_binding text;
SET LOCAL ROLE neondb_owner;

CREATE TABLE berth_setup_control.runtime_confirmation (
  tenancy text PRIMARY KEY,
  binding text NOT NULL CHECK (binding ~ '^[0-9a-f]{64}$'),
  neon_revision uuid,
  oci_revision uuid,
  confirmed_at timestamptz NOT NULL
);

CREATE FUNCTION berth_setup_control.confirm_runtime(
  p_tenancy text, p_authority text, p_neon uuid, p_oci uuid, p_binding text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
    OR p_neon IS DISTINCT FROM (SELECT revision FROM berth_setup_control.revision WHERE tenancy = p_tenancy AND provider = 'neon')
    OR p_oci IS DISTINCT FROM (SELECT revision FROM berth_setup_control.revision WHERE tenancy = p_tenancy AND provider = 'oci')
  THEN RETURN false; END IF;

  INSERT INTO berth_setup_control.runtime_confirmation(tenancy, binding, neon_revision, oci_revision, confirmed_at)
  VALUES (p_tenancy, p_binding, p_neon, p_oci, clock_timestamp())
  ON CONFLICT (tenancy) DO UPDATE SET binding = EXCLUDED.binding, neon_revision = EXCLUDED.neon_revision,
    oci_revision = EXCLUDED.oci_revision, confirmed_at = EXCLUDED.confirmed_at;
  RETURN true;
END $$;

-- Include both active revisions so an old review cannot revive after a different target is selected.
CREATE FUNCTION berth_setup_control.runtime_binding(p_tenancy text, p_runtime text, p_required boolean)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH scope AS (
    SELECT
      (SELECT revision FROM berth_setup_control.revision WHERE tenancy = p_tenancy AND provider = 'neon') AS neon,
      (SELECT revision FROM berth_setup_control.revision WHERE tenancy = p_tenancy AND provider = 'oci') AS oci
  )
  SELECT CASE
    WHEN NOT p_required AND scope.neon IS NULL AND scope.oci IS NULL THEN COALESCE(p_runtime, 'legacy')
    WHEN EXISTS (
      SELECT FROM berth_setup_control.runtime_confirmation c WHERE c.tenancy = p_tenancy
        AND c.binding = p_runtime AND c.neon_revision IS NOT DISTINCT FROM scope.neon
        AND c.oci_revision IS NOT DISTINCT FROM scope.oci
        AND c.confirmed_at <= statement_timestamp()
        AND c.confirmed_at > statement_timestamp() - interval '15 minutes'
    ) THEN encode(sha256(convert_to(jsonb_build_array(p_runtime, scope.neon, scope.oci)::text, 'UTF8')), 'hex')
    ELSE NULL
  END FROM scope
$$;

-- Stamp the plan with the checked scope without granting new writable columns to the role.
CREATE FUNCTION berth_setup_control.bind_provisioning_plan()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.setup_runtime_binding := NULLIF(berth_setup_control.runtime_binding(
    NEW.tenancy, NULLIF(current_setting('berth.setup_runtime', true), ''),
    COALESCE(current_setting('berth.setup_required', true) = 'on', false)
  ), 'legacy');
  RETURN NEW;
END $$;

-- Apply the exact Setup boundary at insert time while preserving original work and cleanup.
CREATE OR REPLACE FUNCTION berth_setup_control.hold_old_provisioning()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE current_binding text;
DECLARE reviewed_binding text;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(NEW.tenancy);
  current_binding := berth_setup_control.runtime_binding(
    NEW.tenancy, NULLIF(current_setting('berth.setup_runtime', true), ''),
    COALESCE(current_setting('berth.setup_required', true) = 'on', false)
  );
  SELECT setup_runtime_binding INTO reviewed_binding FROM berth_bucket.plan WHERE id = NEW.plan;
  IF current_binding IS NULL OR reviewed_binding IS DISTINCT FROM NULLIF(current_binding, 'legacy') THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION berth_setup_control.confirm_runtime(text,text,uuid,uuid,text),
  berth_setup_control.runtime_binding(text,text,boolean), berth_setup_control.bind_provisioning_plan() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION berth_setup_control.confirm_runtime(text,text,uuid,uuid,text) TO berth_setup_target;
GRANT USAGE ON SCHEMA berth_setup_control TO berth_bucket_writer;
GRANT EXECUTE ON FUNCTION berth_setup_control.runtime_binding(text,text,boolean) TO berth_bucket_writer;
RESET ROLE;
CREATE TRIGGER berth_setup_bind_provisioning_plan BEFORE INSERT ON berth_bucket.plan
  FOR EACH ROW EXECUTE FUNCTION berth_setup_control.bind_provisioning_plan();
COMMIT;
