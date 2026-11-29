-- Owner observations live outside the scheduled collector's state and privileges.
BEGIN;
DO $$ BEGIN
  IF current_user <> 'neondb_owner' OR current_database() <> 'neondb' THEN
    RAISE EXCEPTION 'Expected dedicated owner';
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_roles r
    WHERE r.rolname = 'berth_oci_evidence_runtime' AND r.rolcanlogin
      AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb
        OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
  ) THEN
    RAISE EXCEPTION 'Expected dedicated OCI evidence runtime without role memberships';
  END IF;
END $$;

CREATE TABLE berth_oci_allowances.owner_evidence (
  tenancy text NOT NULL CHECK (tenancy ~ '^ocid1\.tenancy\.oc1\.\.[A-Za-z0-9]{1,128}$'),
  meter text NOT NULL CHECK (meter IN ('storage', 'requests')),
  reading jsonb NOT NULL,
  PRIMARY KEY (tenancy, meter)
);

ALTER FUNCTION berth_oci_allowances.storage_snapshot(text) RENAME TO automatic_storage_snapshot;
REVOKE EXECUTE ON FUNCTION berth_oci_allowances.automatic_storage_snapshot(text)
  FROM berth_oci_storage_runtime;

CREATE FUNCTION berth_oci_allowances.storage_snapshot(target text)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  SELECT berth_oci_allowances.automatic_storage_snapshot(target) || COALESCE(
    (SELECT jsonb_build_object('ownerEvidence', jsonb_object_agg(meter, reading - 'tenancy'))
      FROM berth_oci_allowances.owner_evidence WHERE tenancy = target HAVING count(*) > 0),
    '{}'::jsonb
  )
$$;

CREATE FUNCTION berth_oci_allowances.save_owner_evidence(
  target text, account_until timestamptz, observation jsonb
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  checked_at constant timestamptz := clock_timestamp();
  keys text[] := ARRAY['meter', 'tenancy', 'coverage', 'amount', 'unit', 'zeroVerified',
    'evidenceSource', 'source', 'observedAt', 'accountingCutoff', 'expiresAt'];
  evidence_meter text := observation->>'meter';
  amount text := observation->>'amount';
  observed timestamptz;
  cutoff timestamptz;
  expires timestamptz;
  month_start constant timestamptz := date_trunc('month', checked_at, 'UTC');
  month_end constant timestamptz := ((month_start AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC';
BEGIN
  IF evidence_meter = 'requests' THEN
    keys := keys || ARRAY['periodStart', 'periodEnd'];
  END IF;
  IF target IS NULL OR target !~ '^ocid1\.tenancy\.oc1\.\.[A-Za-z0-9]{1,128}$'
    OR jsonb_typeof(observation) IS DISTINCT FROM 'object'
    OR NOT observation ?& keys
    OR observation - keys <> '{}'::jsonb
    OR observation->'tenancy' IS DISTINCT FROM to_jsonb(target)
    OR observation->'source' IS DISTINCT FROM '"owner"'::jsonb
    OR observation->'coverage' IS DISTINCT FROM '"complete"'::jsonb
    OR (observation->'evidenceSource' IN ('"oci-console"'::jsonb, '"oci-usage-report"'::jsonb)) IS DISTINCT FROM true
    OR (observation->'meter' IN ('"storage"'::jsonb, '"requests"'::jsonb)) IS DISTINCT FROM true
    OR observation->'unit' IS DISTINCT FROM to_jsonb(CASE evidence_meter WHEN 'storage' THEN 'bytes'::text ELSE 'requests' END)
    OR jsonb_typeof(observation->'amount') IS DISTINCT FROM 'string'
    OR (amount ~ '^(0|[1-9][0-9]{0,15})$') IS DISTINCT FROM true
    OR amount::numeric > 9007199254740991
    OR observation->'zeroVerified' IS DISTINCT FROM to_jsonb(amount = '0')
    OR EXISTS (
      SELECT FROM unnest(ARRAY['observedAt', 'accountingCutoff', 'expiresAt']) key
      WHERE (observation->>key ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$') IS DISTINCT FROM true
        OR to_char((observation->>key)::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') <> observation->>key
    )
  THEN
    RAISE EXCEPTION 'Invalid owner allowance evidence';
  END IF;
  observed := (observation->>'observedAt')::timestamptz;
  cutoff := (observation->>'accountingCutoff')::timestamptz;
  expires := (observation->>'expiresAt')::timestamptz;
  IF cutoff > observed OR observed > checked_at OR expires <= checked_at
     OR account_until IS NULL OR account_until > checked_at + interval '24 hours'
     OR (
       evidence_meter = 'storage' AND expires <> LEAST(cutoff + interval '2 hours', account_until)
     ) OR (
       evidence_meter = 'requests' AND (
         observation->>'periodStart' IS DISTINCT FROM to_char(month_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
         OR observation->>'periodEnd' IS DISTINCT FROM to_char(month_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
         OR cutoff <= month_start
         OR expires <> LEAST(observed + interval '24 hours', month_end, account_until)
       )
     )
  THEN
    RAISE EXCEPTION 'Invalid owner allowance evidence';
  END IF;

  INSERT INTO berth_oci_allowances.owner_evidence AS saved (tenancy, meter, reading)
    VALUES (target, evidence_meter, observation)
    ON CONFLICT (tenancy, meter) DO UPDATE SET reading = EXCLUDED.reading
      WHERE observation->>'observedAt' >= saved.reading->>'observedAt'
        AND observation->>'accountingCutoff' > saved.reading->>'accountingCutoff';
  IF FOUND THEN
    RETURN true;
  END IF;
  -- A replay is successful without changing the stored freshness or source.
  RETURN EXISTS (
    SELECT FROM berth_oci_allowances.owner_evidence
      WHERE tenancy = target AND meter = evidence_meter
        AND reading - 'expiresAt' = observation - 'expiresAt'
  );
END
$$;

REVOKE ALL ON FUNCTION berth_oci_allowances.storage_snapshot(text),
  berth_oci_allowances.save_owner_evidence(text,timestamptz,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION berth_oci_allowances.storage_snapshot(text) TO berth_oci_storage_runtime;
GRANT USAGE ON SCHEMA berth_oci_allowances TO berth_oci_evidence_runtime;
GRANT EXECUTE ON FUNCTION berth_oci_allowances.save_owner_evidence(text,timestamptz,jsonb)
  TO berth_oci_evidence_runtime;
COMMIT;
