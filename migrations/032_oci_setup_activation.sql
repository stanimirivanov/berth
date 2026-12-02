BEGIN;
SET LOCAL ROLE neondb_owner;

-- Publish immutable D1 custody by opaque IDs and retain exact activation replay.
CREATE TABLE berth_setup_control.oci_activation (
  window_id uuid PRIMARY KEY REFERENCES berth_setup_control.oci_window,
  tenancy text NOT NULL,
  candidate uuid UNIQUE NOT NULL,
  credential_version uuid NOT NULL,
  previous_candidate uuid,
  previous_compartment text,
  verified_at timestamptz NOT NULL
);
CREATE TABLE berth_setup_control.oci_saved (
  tenancy text PRIMARY KEY REFERENCES berth_setup_control.oci_binding(tenancy),
  window_id uuid UNIQUE NOT NULL REFERENCES berth_setup_control.oci_activation
);

-- A provider-free snapshot includes the latest window for the requested immutable draft.
CREATE FUNCTION berth_setup_control.oci_setup_status(p_tenancy text, p_candidate uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object(
    'authority', berth_setup_control.authority(b.tenancy), 'tenancy', b.tenancy,
    'region', b.region, 'namespace', b.namespace, 'revision', r.revision,
    'saved', CASE WHEN s.window_id IS NOT NULL THEN jsonb_build_object(
      'candidate', ac.candidate, 'credentialVersion', ac.credential_version,
      'window', sw.id, 'attempt', sw.attempt, 'compartment', sw.compartment,
      'verifiedAt', berth_request_activity.iso(ac.verified_at)) END,
    'window', CASE WHEN w.id IS NOT NULL THEN jsonb_build_object(
      'id', w.id, 'attempt', w.attempt, 'intent', w.intent,
      'credentialVersion', w.credential_version, 'expectedRevision', w.expected_revision,
      'compartment', w.compartment, 'deadline', berth_request_activity.iso(w.deadline),
      'verifiedAt', berth_request_activity.iso(w.verified_at),
      'proofExpiresAt', berth_request_activity.iso(w.verified_at + interval '15 minutes'),
      'state', CASE
        WHEN published.window_id IS NOT NULL THEN 'activated'
        WHEN w.verified_at IS NOT NULL AND (
          a.hold_transaction IS DISTINCT FROM w.hold_transaction OR statement_timestamp() >= w.verified_at + interval '15 minutes'
        ) THEN 'expired'
        WHEN w.verified_at IS NOT NULL AND NOT a.held AND a.attested_at >= w.drained_at THEN 'ready'
        WHEN w.verified_at IS NOT NULL THEN 'verified'
        WHEN w.sealed_at IS NOT NULL THEN 'sealed'
        WHEN statement_timestamp() >= w.deadline OR a.hold_transaction IS DISTINCT FROM w.hold_transaction
          OR NOT a.held THEN 'expired'
        ELSE 'open' END,
      'reads', COALESCE((SELECT jsonb_object_agg(q.step, q.outcome)
        FROM berth_setup_control.oci_read q WHERE q.window_id = w.id), '{}'::jsonb)) END)
  FROM berth_setup_control.oci_binding b
  LEFT JOIN berth_setup_control.revision r ON (r.tenancy, r.provider) = (b.tenancy, 'oci')
  LEFT JOIN berth_setup_control.oci_saved s ON s.tenancy = b.tenancy
  LEFT JOIN berth_setup_control.oci_activation ac ON ac.window_id = s.window_id
  LEFT JOIN berth_setup_control.oci_window sw ON sw.id = s.window_id
  LEFT JOIN berth_request_activity.authority a ON a.tenancy = b.tenancy
  LEFT JOIN LATERAL (
    SELECT * FROM berth_setup_control.oci_window latest
    WHERE latest.tenancy = b.tenancy AND latest.candidate = p_candidate
    ORDER BY latest.authorized_at DESC, latest.id DESC LIMIT 1
  ) w ON true
  LEFT JOIN berth_setup_control.oci_activation published ON published.window_id = w.id
  WHERE b.tenancy = p_tenancy
$$;

-- Evaluate the proof, its exact predecessor and target blockers while holding the same tenancy lock.
CREATE FUNCTION berth_setup_control.activate_oci_verification(
  p_tenancy text, p_authority text, p_window uuid, p_attempt uuid, p_candidate uuid,
  p_credential uuid, p_previous uuid, p_previous_candidate uuid, p_previous_compartment text,
  p_region text, p_namespace text, p_compartment text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
DECLARE
  w berth_setup_control.oci_window%ROWTYPE;
  prior berth_setup_control.oci_activation%ROWTYPE;
  proof jsonb;
  reason text;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF current_setting('transaction_isolation') <> 'read committed'
    OR p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
  THEN RETURN 'setup-changed'; END IF;
  SELECT * INTO w FROM berth_setup_control.oci_window
    WHERE (tenancy, id, attempt, candidate, credential_version, compartment)
      = (p_tenancy, p_window, p_attempt, p_candidate, p_credential, p_compartment)
      AND expected_revision IS NOT DISTINCT FROM p_previous;
  IF NOT FOUND OR NOT EXISTS (
    SELECT FROM berth_setup_control.oci_binding
    WHERE (tenancy, region, namespace) = (p_tenancy, p_region, p_namespace)
  ) THEN RETURN 'setup-changed'; END IF;
  IF w.verified_at IS NULL THEN RETURN 'proof-unavailable'; END IF;
  SELECT * INTO prior FROM berth_setup_control.oci_activation WHERE candidate = p_candidate;
  IF FOUND THEN
    RETURN CASE WHEN prior.window_id = p_window
      AND prior.previous_candidate IS NOT DISTINCT FROM p_previous_candidate
      AND prior.previous_compartment IS NOT DISTINCT FROM p_previous_compartment
      THEN 'activated' ELSE 'setup-changed' END;
  END IF;
  SELECT ac.* INTO prior FROM berth_setup_control.oci_saved s
    JOIN berth_setup_control.oci_activation ac USING (window_id) WHERE s.tenancy = p_tenancy;
  IF prior.candidate IS DISTINCT FROM p_previous_candidate OR p_previous IS DISTINCT FROM (
    SELECT revision FROM berth_setup_control.revision WHERE (tenancy, provider) = (p_tenancy, 'oci')
  ) OR (prior.window_id IS NOT NULL AND p_previous_compartment IS DISTINCT FROM (
    SELECT compartment FROM berth_setup_control.oci_window WHERE id = prior.window_id
  )) THEN RETURN 'setup-changed'; END IF;
  IF (w.intent = 'first-selection' AND (p_previous IS NOT NULL OR p_previous_compartment IS NOT NULL))
    OR (w.intent = 'replace-target' AND p_previous_compartment IS NULL)
    OR (w.intent IN ('saved-target', 'reconnect', 'rotate-key') AND p_previous_compartment IS DISTINCT FROM p_compartment)
    OR (w.intent = 'saved-target' AND prior.credential_version IS NOT NULL AND prior.credential_version <> p_credential)
  THEN RETURN 'setup-changed'; END IF;

  proof := berth_setup_control.oci_verification_proof(p_tenancy, p_authority, p_window, p_attempt);
  IF proof IS NULL OR clock_timestamp() >= w.verified_at + interval '15 minutes' OR NOT EXISTS (
    SELECT FROM berth_request_activity.authority WHERE tenancy = p_tenancy AND hold_transaction = w.hold_transaction
  ) THEN RETURN 'proof-unavailable'; END IF;
  IF w.intent <> 'saved-target' AND NOT (proof->>'reattested')::boolean THEN RETURN 'drain-required'; END IF;
  IF p_previous_compartment IS DISTINCT FROM p_compartment THEN
    reason := berth_setup_control.blocker(p_tenancy);
    IF reason IS NOT NULL THEN RETURN reason; END IF;
    INSERT INTO berth_setup_control.revision(tenancy, provider, revision)
    VALUES (p_tenancy, 'oci', p_window)
    ON CONFLICT (tenancy, provider) DO UPDATE SET revision = EXCLUDED.revision;
  END IF;
  INSERT INTO berth_setup_control.oci_activation
    (window_id, tenancy, candidate, credential_version, previous_candidate, previous_compartment, verified_at)
  VALUES (p_window, p_tenancy, p_candidate, p_credential, p_previous_candidate, p_previous_compartment, w.verified_at);
  INSERT INTO berth_setup_control.oci_saved (tenancy, window_id) VALUES (p_tenancy, p_window)
  ON CONFLICT (tenancy) DO UPDATE SET window_id = EXCLUDED.window_id;
  RETURN 'activated';
END $$;

-- Fence the old proof-free OCI publication entry point while preserving Neon activation.
ALTER FUNCTION berth_setup_control.activate(text,text,uuid,uuid,text) RENAME TO activate_target;
REVOKE EXECUTE ON FUNCTION berth_setup_control.activate_target(text,text,uuid,uuid,text) FROM berth_setup_target;
CREATE FUNCTION berth_setup_control.activate(
  p_tenancy text, p_provider text, p_previous uuid, p_revision uuid, p_authority text
) RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN p_provider = 'neon'
    THEN berth_setup_control.activate_target(p_tenancy, p_provider, p_previous, p_revision, p_authority)
    ELSE 'setup-changed' END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA berth_setup_control FROM PUBLIC;
GRANT EXECUTE ON FUNCTION berth_setup_control.activate(text,text,uuid,uuid,text),
  berth_setup_control.activate_oci_verification(text,text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,text,text)
  TO berth_setup_target;
GRANT EXECUTE ON FUNCTION berth_setup_control.oci_setup_status(text,uuid) TO berth_setup_verification;
COMMIT;
