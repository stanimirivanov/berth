-- OCI Setup read authority and accounting are separate from credential custody and activation.
BEGIN;
CREATE ROLE berth_setup_verification NOLOGIN NOINHERIT;
GRANT SELECT ON berth_bucket.verification, berth_bucket.name_refresh, berth_bucket.name_refresh_request TO neondb_owner;
SET LOCAL ROLE neondb_owner;

ALTER TABLE berth_request_activity.authority ADD COLUMN hold_transaction xid8 NOT NULL DEFAULT pg_current_xact_id();

CREATE OR REPLACE FUNCTION berth_request_activity.hold(p_tenancy text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  INSERT INTO berth_request_activity.authority (tenancy, held_at, hold_transaction)
  VALUES (p_tenancy, clock_timestamp(), pg_current_xact_id())
  ON CONFLICT (tenancy) DO UPDATE SET held_at = EXCLUDED.held_at, held = true,
    hold_transaction = EXCLUDED.hold_transaction;
END $$;

CREATE TABLE berth_setup_control.oci_binding (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  tenancy text NOT NULL UNIQUE REFERENCES berth_request_activity.authority,
  region text NOT NULL CHECK (region ~ '^[a-z]{2}-[a-z]+-[1-9][0-9]?$'),
  namespace text NOT NULL CHECK (namespace ~* '^[a-z0-9][a-z0-9_-]{0,62}$'),
  account_observed_at timestamptz NOT NULL
);

CREATE TABLE berth_setup_control.oci_window (
  id uuid PRIMARY KEY,
  attempt uuid NOT NULL UNIQUE,
  tenancy text NOT NULL REFERENCES berth_setup_control.oci_binding(tenancy),
  held_at timestamptz NOT NULL,
  hold_transaction xid8 NOT NULL,
  intent text NOT NULL CHECK (intent IN ('saved-target', 'reconnect', 'rotate-key', 'first-selection', 'replace-target')),
  candidate uuid NOT NULL,
  credential_version uuid NOT NULL,
  expected_revision uuid,
  compartment text CHECK (compartment ~ '^ocid1\.compartment\.oc1\.\.[A-Za-z0-9]{1,128}$' OR compartment = tenancy),
  authorized_at timestamptz NOT NULL,
  owner_deadline timestamptz NOT NULL,
  deadline timestamptz NOT NULL,
  sealed_at timestamptz,
  drained_at timestamptz,
  verified_at timestamptz,
  CHECK (authorized_at < deadline AND deadline <= owner_deadline),
  CHECK (drained_at IS NULL OR (sealed_at IS NOT NULL AND drained_at >= sealed_at)),
  CHECK (verified_at IS NULL OR (sealed_at = verified_at AND compartment IS NOT NULL))
);
CREATE UNIQUE INDEX one_oci_setup_window ON berth_setup_control.oci_window (tenancy) WHERE drained_at IS NULL;

CREATE TABLE berth_setup_control.oci_read (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  window_id uuid NOT NULL REFERENCES berth_setup_control.oci_window,
  step text NOT NULL CHECK (step IN ('discovery-namespace', 'search-namespace', 'verify-namespace', 'verify-buckets')),
  compartment text,
  dispatched_at timestamptz NOT NULL,
  deadline timestamptz NOT NULL CHECK (deadline > dispatched_at),
  settled_at timestamptz,
  outcome text CHECK (outcome IN ('ok', 'failed', 'unknown')),
  charged_at timestamptz CHECK (charged_at >= dispatched_at),
  resolved_at timestamptz,
  receipt_digest text CHECK (receipt_digest ~ '^[0-9a-f]{64}$'),
  not_dispatched boolean NOT NULL DEFAULT false,
  UNIQUE (window_id, step),
  CHECK ((step = 'verify-buckets') = (compartment IS NOT NULL)),
  CHECK ((settled_at IS NULL) = (outcome IS NULL)),
  CHECK (receipt_digest IS NULL OR charged_at IS NOT NULL),
  CHECK ((resolved_at IS NOT NULL) = (charged_at IS NOT NULL OR not_dispatched)),
  CHECK (NOT not_dispatched OR (charged_at IS NULL AND outcome IS DISTINCT FROM 'ok'))
);

-- The owner pins one managed tenancy and periodically renews its Always Free-only observation.
CREATE FUNCTION berth_setup_control.bind_oci_verification(
  p_tenancy text, p_authority text, p_region text, p_namespace text, p_observed_at timestamptz
) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE now_at timestamptz;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  now_at := clock_timestamp();
  IF p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
    OR p_observed_at IS NULL OR NOT isfinite(p_observed_at)
    OR p_observed_at <= now_at - interval '24 hours' OR p_observed_at > now_at
  THEN RAISE EXCEPTION 'Invalid managed OCI Setup binding'; END IF;
  INSERT INTO berth_setup_control.oci_binding AS saved (tenancy, region, namespace, account_observed_at)
  VALUES (p_tenancy, p_region, p_namespace, p_observed_at)
  ON CONFLICT (singleton) DO UPDATE SET account_observed_at = EXCLUDED.account_observed_at
    WHERE (saved.tenancy, saved.region, saved.namespace) = (EXCLUDED.tenancy, EXCLUDED.region, EXCLUDED.namespace)
      AND saved.account_observed_at <= EXCLUDED.account_observed_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid managed OCI Setup binding'; END IF;
END $$;

-- Stop independent paths by owner observation. Check for still-valid managed dispatch claims as well.
CREATE FUNCTION berth_setup_control.managed_dispatch_drained(p_tenancy text, p_checked_at timestamptz)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT NOT EXISTS (
    SELECT FROM berth_bucket.operation o WHERE o.tenancy = p_tenancy AND o.lease_until > p_checked_at
  ) AND NOT EXISTS (
    SELECT FROM berth_bucket.retry r JOIN berth_bucket.operation o ON o.id = r.operation
    WHERE o.tenancy = p_tenancy AND (r.proof IS NULL OR r.observed_at > p_checked_at) AND r.deadline > p_checked_at
  ) AND NOT EXISTS (
    SELECT FROM berth_bucket.verification v JOIN berth_bucket.operation o ON o.id = v.operation
    WHERE o.tenancy = p_tenancy AND (v.settled_at IS NULL OR v.settled_at > p_checked_at) AND v.deadline > p_checked_at
  ) AND NOT EXISTS (
    SELECT FROM berth_bucket.teardown t JOIN berth_bucket.operation o ON o.id = t.provisioning
    WHERE o.tenancy = p_tenancy AND t.lease_until > p_checked_at
  ) AND NOT EXISTS (
    SELECT FROM berth_bucket.name_refresh_request r JOIN berth_bucket.name_refresh a ON a.id = r.attempt
    WHERE a.tenancy = p_tenancy AND (r.settled_at IS NULL OR r.settled_at > p_checked_at) AND r.deadline > p_checked_at
  )
$$;

-- Qualify the same two request meter sources as managed admission, using facts persisted by their restricted writers.
CREATE FUNCTION berth_setup_control.oci_request_meter(p_tenancy text, p_now timestamptz)
RETURNS TABLE (used bigint, cutoff timestamptz, expires_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH snapshot AS (
    SELECT berth_oci_allowances.storage_snapshot(p_tenancy) AS data
  ), candidate AS (
    SELECT 1 AS priority, data#>'{monthly,requests,reading}' AS reading,
      data#>>'{monthly,requests,reading,used}' AS used,
      data#>>'{provenance,pending,overdueAt}' AS pending_until
    FROM snapshot WHERE data#>'{monthly,requests,gap}' = 'null'::jsonb AND (
      data#>>'{provenance,pending}' IS NULL OR (
        data#>>'{provenance,pending,startedAt}' IS NOT NULL
        AND (data#>>'{provenance,pending,overdueAt}')::timestamptz > p_now
        AND data#>>'{provenance,pending,previousObservationStale}' IS DISTINCT FROM 'true'
      )
    )
    UNION ALL
    SELECT 2, data#>'{ownerEvidence,requests}', data#>>'{ownerEvidence,requests,amount}', NULL FROM snapshot
  )
  SELECT c.used::bigint, (reading->>'accountingCutoff')::timestamptz,
    LEAST((reading->>'expiresAt')::timestamptz, c.pending_until::timestamptz)
  FROM candidate c CROSS JOIN snapshot s
  WHERE s.data->>'gap' IS DISTINCT FROM 'account-unverified'
    AND s.data#>>'{monthly,requests,gap}' IS DISTINCT FROM 'account-unverified'
    AND s.data#>>'{monthly,outbound,gap}' IS DISTINCT FROM 'account-unverified'
    AND reading->>'coverage' = 'complete' AND c.used ~ '^(0|[1-9][0-9]{0,15})$'
    AND reading->>'periodStart' = berth_request_activity.iso(date_trunc('month', p_now, 'UTC'))
    AND reading->>'periodEnd' = berth_request_activity.iso(
      (date_trunc('month', p_now AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC')
    AND (reading->>'accountingCutoff')::timestamptz > date_trunc('month', p_now, 'UTC')
    AND (reading->>'accountingCutoff')::timestamptz <= (reading->>'observedAt')::timestamptz
    AND (reading->>'observedAt')::timestamptz <= p_now
    AND (reading->>'expiresAt')::timestamptz > p_now
    AND CASE c.priority WHEN 1 THEN reading->>'sku' = 'B91627' AND reading->>'source' = 'OCI Usage API'
      ELSE reading->>'meter' = 'requests' AND reading->>'unit' = 'requests' AND reading->>'source' = 'owner' END
  ORDER BY c.priority LIMIT 1
$$;

-- Count the retained projection plus native managed requests and unused reserves. Cutoff is inclusive.
CREATE FUNCTION berth_setup_control.oci_headroom(
  p_tenancy text, p_now timestamptz, p_required integer, p_exclude_window uuid
) RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  now_ms timestamptz := date_trunc('milliseconds', p_now);
  activity jsonb := berth_request_activity.facts(p_tenancy, now_ms);
  meter record;
  account_at timestamptz;
  available boolean;
BEGIN
  SELECT account_observed_at INTO account_at FROM berth_setup_control.oci_binding WHERE tenancy = p_tenancy;
  IF activity IS NULL OR account_at IS NULL OR account_at > p_now OR account_at + interval '24 hours' <= p_now
  THEN RETURN NULL; END IF;
  SELECT * INTO meter FROM berth_setup_control.oci_request_meter(p_tenancy, p_now);
  IF NOT FOUND THEN RETURN NULL; END IF;

  WITH live AS MATERIALIZED (
    SELECT o.id, o.state, o.retry_verified_at, o.verification_resolved_at, p.execution_expires_at
    FROM berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan
    WHERE o.tenancy = p_tenancy AND o.removed_at IS NULL AND o.retry_closed_at IS NULL
      AND o.state IN ('queued', 'waiting', 'creating', 'created', 'uncertain', 'succeeded')
  ), reserves AS MATERIALIZED (
    SELECT id, requests FROM jsonb_to_recordset(activity->'activeReserves') AS r(id text, requests integer)
    WHERE id IS DISTINCT FROM 'setup-window-' || p_exclude_window
    UNION ALL SELECT id::text || '-cleanup', 40 FROM live
    UNION ALL SELECT id::text, 160 FROM live WHERE state <> 'succeeded' AND retry_verified_at IS NULL
      AND verification_resolved_at IS NULL AND execution_expires_at > p_now
    UNION ALL SELECT a.id::text, 2 FROM berth_bucket.retry a JOIN live o ON o.id = a.operation
      WHERE o.retry_verified_at IS NULL AND o.verification_resolved_at IS NULL AND a.approved_at IS NOT NULL
        AND a.phase IN ('queued', 'creating', 'created')
        AND (CASE WHEN a.phase = 'queued' THEN a.creation_cutoff ELSE a.expires_at END) > p_now
    UNION ALL SELECT a.id::text, cardinality(a.compartments) FROM berth_bucket.name_refresh a
      WHERE a.tenancy = p_tenancy AND a.phase = 'pending' AND a.expires_at > p_now
        AND a.period_start = date_trunc('month', p_now, 'UTC') AND a.compartments IS NOT NULL
        AND NOT EXISTS (SELECT FROM berth_bucket.name_refresh_request r
          WHERE r.attempt = a.id AND r.settled_at IS NULL AND r.deadline <= p_now)
    LIMIT 100001
  ), raw_dispatches AS NOT MATERIALIZED (
    SELECT id, reserve, "dispatchedAt" AS dispatched_at, "chargedAt" AS charged_at,
      COALESCE("notDispatched", false) AS not_dispatched
    FROM jsonb_to_recordset(activity->'dispatches') AS d(id text, reserve text, "dispatchedAt" timestamptz,
      "chargedAt" timestamptz, "notDispatched" boolean)
    UNION ALL SELECT r.id::text, (CASE WHEN a.scope = 'after-expiry' THEN a.id ELSE r.operation END)::text,
      r.dispatched_at, r.charged_at, false FROM berth_bucket.request r
      JOIN berth_bucket.operation o ON o.id = r.operation LEFT JOIN berth_bucket.retry a ON a.id = r.retry
      WHERE o.tenancy = p_tenancy
    UNION ALL SELECT r.id::text, (CASE WHEN r.scope = 'original-window' THEN r.operation END)::text, r.started_at,
      CASE WHEN r.proof->>'kind' <> 'inconclusive' THEN r.observed_at END, false
      FROM berth_bucket.retry r JOIN berth_bucket.operation o ON o.id = r.operation WHERE o.tenancy = p_tenancy
    UNION ALL SELECT v.id::text, NULL, v.started_at,
      CASE WHEN v.result IN ('verified-present','verification-inconclusive','verification-mismatch','verification-stale')
        THEN v.settled_at END, false
      FROM berth_bucket.verification v JOIN berth_bucket.operation o ON o.id = v.operation WHERE o.tenancy = p_tenancy
    UNION ALL SELECT r.id::text, t.provisioning::text || '-cleanup', r.dispatched_at, r.charged_at, false
      FROM berth_bucket.teardown_request r JOIN berth_bucket.teardown t ON t.id = r.teardown
      JOIN berth_bucket.operation o ON o.id = t.provisioning WHERE o.tenancy = p_tenancy
    UNION ALL SELECT r.id::text, r.attempt::text, r.dispatched_at, r.charged_at, false
      FROM berth_bucket.name_refresh_request r JOIN berth_bucket.name_refresh a ON a.id = r.attempt
      WHERE a.tenancy = p_tenancy AND r.compartment IS NOT NULL
  ), dispatches AS MATERIALIZED (
    SELECT d.* FROM raw_dispatches d WHERE (d.charged_at IS NULL AND NOT d.not_dispatched)
      OR d.charged_at >= date_trunc('month', p_now, 'UTC')
      OR EXISTS (SELECT FROM reserves r WHERE r.id = d.reserve)
    LIMIT 100001
  ), debits AS (
    SELECT reserve, count(*) AS used FROM dispatches WHERE reserve IS NOT NULL GROUP BY reserve
  )
  SELECT meter.used + p_required
      + (SELECT count(*) FROM dispatches WHERE NOT not_dispatched
        AND (charged_at IS NULL OR charged_at > meter.cutoff))
      + COALESCE((SELECT sum(r.requests - COALESCE(d.used, 0)) FROM reserves r LEFT JOIN debits d ON d.reserve = r.id), 0)
      <= 50000
    AND (SELECT count(*) FROM reserves) <= 100000 AND (SELECT count(*) FROM dispatches) <= 100000
    AND NOT EXISTS (SELECT FROM reserves GROUP BY id HAVING count(*) > 1)
    AND NOT EXISTS (SELECT FROM dispatches GROUP BY id HAVING count(*) > 1)
    AND NOT EXISTS (SELECT FROM dispatches WHERE dispatched_at > p_now OR charged_at > p_now OR charged_at < dispatched_at)
    AND NOT EXISTS (SELECT FROM reserves r JOIN debits d ON d.reserve = r.id WHERE r.requests < d.used)
  INTO available;
  RETURN CASE WHEN available THEN LEAST(meter.expires_at, account_at + interval '24 hours',
    (activity->>'coverageObservedAt')::timestamptz + interval '15 minutes',
    (date_trunc('month', p_now AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC') END;
END $$;

-- Both stop procedures require checks made against the latest retained request activity.
CREATE FUNCTION berth_request_activity.owner_evidence_current(p_tenancy text, p_checked_at timestamptz)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT NOT EXISTS (
    SELECT FROM berth_request_activity.revision WHERE tenancy = p_tenancy AND published_at > p_checked_at
  ) AND NOT EXISTS (
    SELECT FROM berth_request_activity.source WHERE tenancy = p_tenancy AND closed_at > p_checked_at
  ) AND NOT EXISTS (
    SELECT FROM berth_request_activity.local_resolution WHERE tenancy = p_tenancy AND observed_at > p_checked_at
  )
$$;
REVOKE ALL ON FUNCTION berth_request_activity.owner_evidence_current(text,timestamptz) FROM PUBLIC;

-- Validate the observed stop against the committed hold and latest source publications under the tenancy lock.
CREATE FUNCTION berth_setup_control.oci_drain_evidence(
  p_tenancy text, p_hold timestamptz, p_checked_at timestamptz, p_checks jsonb, p_now timestamptz
) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(isfinite(p_checked_at) AND p_checked_at BETWEEN GREATEST(p_hold, p_now - interval '15 minutes') AND p_now
    AND p_checks = '{"hostedTriggersStopped":true,"queuedDeliveriesDrained":true,"executorRoutesStopped":true,
      "retryChecksStopped":true,"continuationsStopped":true,"ownerRunsStopped":true,"inventoryComplete":true,
      "reservesVerified":true,"managedDispatchDrained":true}'::jsonb
    AND berth_request_activity.owner_evidence_current(p_tenancy, p_checked_at)
    AND berth_setup_control.managed_dispatch_drained(p_tenancy, p_checked_at), false)
$$;

CREATE FUNCTION berth_setup_control.authorize_oci_verification(
  p_tenancy text, p_authority text, p_window uuid, p_attempt uuid, p_intent text,
  p_candidate uuid, p_credential uuid, p_compartment text, p_previous uuid,
  p_deadline timestamptz, p_checked_at timestamptz, p_checks jsonb
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
DECLARE
  now_at timestamptz;
  held record;
  expiry timestamptz;
  cap integer;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  now_at := clock_timestamp();
  IF p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
    OR NOT EXISTS (SELECT FROM berth_setup_control.oci_binding WHERE tenancy = p_tenancy)
  THEN RETURN 'binding-unavailable'; END IF;
  SELECT held_at, hold_transaction INTO held FROM berth_request_activity.authority
    WHERE tenancy = p_tenancy AND berth_request_activity.authority.held;
  IF NOT FOUND OR held.hold_transaction = pg_current_xact_id()
    OR current_setting('transaction_isolation') <> 'read committed'
  THEN RETURN 'hold-required'; END IF;
  IF EXISTS (SELECT FROM berth_setup_control.oci_window WHERE tenancy = p_tenancy AND drained_at IS NULL)
  THEN RETURN 'window-in-use'; END IF;
  IF NOT berth_setup_control.oci_drain_evidence(p_tenancy, held.held_at, p_checked_at, p_checks, now_at)
  THEN RETURN 'drain-required'; END IF;
  IF p_previous IS DISTINCT FROM (SELECT revision FROM berth_setup_control.revision
    WHERE tenancy = p_tenancy AND provider = 'oci') THEN RETURN 'revision-changed'; END IF;
  cap := CASE
    WHEN p_intent IN ('saved-target', 'reconnect', 'rotate-key') AND p_compartment IS NOT NULL THEN 2
    WHEN p_intent IN ('first-selection', 'replace-target') THEN 4
  END;
  IF cap IS NULL OR p_window IS NULL OR p_attempt IS NULL OR p_candidate IS NULL OR p_credential IS NULL
    OR (p_compartment IS NOT NULL AND p_compartment <> p_tenancy
      AND p_compartment !~ '^ocid1\.compartment\.oc1\.\.[A-Za-z0-9]{1,128}$')
    OR p_deadline IS NULL OR NOT isfinite(p_deadline) OR p_deadline <= now_at
  THEN RETURN 'invalid-intent'; END IF;
  expiry := berth_setup_control.oci_headroom(p_tenancy, now_at, cap, NULL);
  IF expiry IS NULL THEN RETURN 'headroom-unavailable'; END IF;
  expiry := LEAST(expiry, p_deadline, now_at + interval '15 minutes');
  IF expiry <= clock_timestamp() THEN RETURN 'headroom-unavailable'; END IF;
  INSERT INTO berth_setup_control.oci_window (id, attempt, tenancy, held_at, hold_transaction, intent, candidate,
    credential_version, expected_revision, compartment, authorized_at, owner_deadline, deadline)
  VALUES (p_window, p_attempt, p_tenancy, held.held_at, held.hold_transaction, p_intent, p_candidate, p_credential, p_previous,
    p_compartment, now_at, p_deadline, expiry)
  ON CONFLICT DO NOTHING;
  RETURN CASE WHEN FOUND THEN 'authorized' ELSE 'window-in-use' END;
END $$;

-- A call returning dispatch belongs to the single transaction that inserted the receipt.
CREATE FUNCTION berth_setup_control.claim_oci_verification_read(
  p_tenancy text, p_authority text, p_window uuid, p_attempt uuid, p_step text, p_compartment text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
DECLARE
  now_at timestamptz;
  held berth_setup_control.oci_window%ROWTYPE;
  saved berth_setup_control.oci_read%ROWTYPE;
  pinned berth_setup_control.oci_binding%ROWTYPE;
  expiry timestamptz;
  operation text;
  unavailable constant jsonb := '{"kind":"unavailable"}'::jsonb;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF current_setting('transaction_isolation') <> 'read committed'
    OR p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
  THEN RETURN unavailable; END IF;
  SELECT * INTO held FROM berth_setup_control.oci_window
    WHERE (tenancy, id, attempt) = (p_tenancy, p_window, p_attempt);
  IF NOT FOUND THEN RETURN unavailable; END IF;
  SELECT * INTO saved FROM berth_setup_control.oci_read WHERE (window_id, step) = (p_window, p_step);
  IF FOUND THEN
    IF saved.compartment IS DISTINCT FROM p_compartment THEN RETURN unavailable; END IF;
    RETURN jsonb_build_object('kind', 'replayed', 'receipt', saved.id, 'outcome', saved.outcome);
  END IF;
  now_at := clock_timestamp();
  IF held.sealed_at IS NOT NULL OR now_at >= held.deadline OR NOT EXISTS (
    SELECT FROM berth_request_activity.authority WHERE tenancy = p_tenancy AND berth_request_activity.authority.held
      AND hold_transaction = held.hold_transaction
  ) THEN RETURN unavailable; END IF;
  IF EXISTS (SELECT FROM berth_setup_control.oci_read WHERE window_id = p_window AND outcome IS DISTINCT FROM 'ok')
  THEN RETURN unavailable; END IF;
  operation := CASE
    WHEN p_step = 'verify-buckets' AND p_compartment IS NOT NULL
      AND (p_compartment = p_tenancy OR p_compartment ~ '^ocid1\.compartment\.oc1\.\.[A-Za-z0-9]{1,128}$')
      AND (held.compartment IS NULL OR held.compartment = p_compartment)
      AND EXISTS (SELECT FROM berth_setup_control.oci_read WHERE window_id = p_window AND step = 'verify-namespace')
      THEN 'list-buckets'
    WHEN p_step = 'verify-namespace' AND p_compartment IS NULL THEN 'get-namespace'
    WHEN p_step IN ('discovery-namespace', 'search-namespace') AND p_compartment IS NULL
      AND held.intent IN ('first-selection', 'replace-target')
      AND NOT EXISTS (SELECT FROM berth_setup_control.oci_read WHERE window_id = p_window AND step = 'verify-namespace')
      AND (p_step = 'discovery-namespace' OR EXISTS (
        SELECT FROM berth_setup_control.oci_read WHERE window_id = p_window AND step = 'discovery-namespace'))
      THEN 'get-namespace'
  END;
  IF operation IS NULL THEN RETURN unavailable; END IF;
  expiry := berth_setup_control.oci_headroom(p_tenancy, now_at, 1, p_window);
  IF expiry IS NULL THEN RETURN unavailable; END IF;
  expiry := LEAST(expiry, held.deadline, now_at + interval '10 seconds');
  SELECT * INTO STRICT pinned FROM berth_setup_control.oci_binding WHERE tenancy = p_tenancy;
  now_at := clock_timestamp();
  IF now_at >= expiry THEN RETURN unavailable; END IF;
  INSERT INTO berth_setup_control.oci_read (window_id, step, compartment, dispatched_at, deadline)
    VALUES (p_window, p_step, p_compartment, date_trunc('milliseconds', now_at), expiry) RETURNING * INTO saved;
  RETURN jsonb_build_object('kind', 'dispatch', 'receipt', saved.id,
    'operation', operation, 'deadline', berth_request_activity.iso(expiry),
    'remainingMs', GREATEST(0, floor(extract(epoch FROM expiry - clock_timestamp()) * 1000)),
    'tenancy', p_tenancy, 'region', pinned.region, 'namespace', pinned.namespace, 'compartment', p_compartment);
END $$;

-- Native Setup reads participate in the same fact identity and reserve rules as retained sources.
CREATE OR REPLACE FUNCTION berth_request_activity.facts(p_tenancy text, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  held timestamptz;
  period_start timestamptz := date_trunc('month', p_now, 'UTC');
  covered_at timestamptz;
  result jsonb;
BEGIN
  SELECT held_at INTO held FROM berth_request_activity.authority WHERE tenancy = p_tenancy;
  IF NOT FOUND OR NOT EXISTS (
    SELECT FROM berth_request_activity.source WHERE tenancy = p_tenancy AND kind <> 'synthetic'
  ) OR EXISTS (
    SELECT FROM berth_request_activity.source s
    LEFT JOIN berth_request_activity.revision r ON (r.tenancy, r.source) = (s.tenancy, s.id)
    WHERE s.tenancy = p_tenancy AND s.kind <> 'synthetic' AND (
      s.kind = 'retained' AND (r.revision IS NULL OR r.conflicting OR r.observed_at > p_now
      OR s.closed_at IS NULL AND (
        r.published_at < held OR r.observed_at < GREATEST(period_start, date_trunc('milliseconds', held))
        OR r.observed_at <= p_now - interval '15 minutes'
      ))
    )
  ) THEN RETURN NULL; END IF;
  SELECT COALESCE(min(r.observed_at), p_now) INTO covered_at
    FROM berth_request_activity.revision r JOIN berth_request_activity.source s
      ON (r.tenancy, r.source) = (s.tenancy, s.id)
    WHERE r.tenancy = p_tenancy AND s.closed_at IS NULL;

  WITH legacy AS MATERIALIZED (
    SELECT * FROM berth_request_activity.legacy(p_tenancy, p_now)
  ), reserves AS MATERIALIZED (
    SELECT id, requests, kind FROM berth_request_activity.reserve WHERE tenancy = p_tenancy
    UNION
    SELECT id, requests, kind FROM legacy WHERE requests IS NOT NULL
    UNION
    SELECT 'setup-window-' || w.id, CASE WHEN w.intent IN ('first-selection', 'replace-target') THEN 4 ELSE 2 END,
      'other' FROM berth_setup_control.oci_window w
    JOIN berth_request_activity.authority a ON a.tenancy = w.tenancy AND a.held AND w.hold_transaction = a.hold_transaction
    WHERE w.tenancy = p_tenancy AND w.sealed_at IS NULL AND w.deadline > p_now
    LIMIT 100001
  ), raw_dispatches AS NOT MATERIALIZED (
    SELECT id, reserve, dispatched_at, charged_at, not_dispatched
    FROM berth_request_activity.dispatch WHERE tenancy = p_tenancy
    UNION ALL
    SELECT l.id, l.reserve, l.dispatched_at, c.charged_at, l.not_dispatched OR COALESCE(c.not_dispatched, false)
    FROM legacy l LEFT JOIN berth_request_activity.local_resolution c ON (c.tenancy, c.id) = (p_tenancy, l.id)
    WHERE l.requests IS NULL
    UNION ALL
    SELECT 'setup-read-' || r.id, 'setup-window-' || w.id, r.dispatched_at, r.charged_at, r.not_dispatched
    FROM berth_setup_control.oci_read r JOIN berth_setup_control.oci_window w ON w.id = r.window_id
    WHERE w.tenancy = p_tenancy
  ), dispatches AS MATERIALIZED (
    SELECT DISTINCT d.* FROM raw_dispatches d
    LEFT JOIN (SELECT DISTINCT id FROM reserves) r ON r.id = d.reserve
    WHERE d.charged_at >= period_start OR (d.charged_at IS NULL AND NOT d.not_dispatched) OR r.id IS NOT NULL
    LIMIT 100001
  ), debits AS (
    SELECT reserve, count(*) AS used FROM dispatches WHERE reserve IS NOT NULL GROUP BY reserve
  )
  SELECT CASE WHEN
      (SELECT count(*) FROM legacy) > 100000 OR EXISTS (SELECT FROM legacy WHERE id IS NULL)
      OR EXISTS (SELECT FROM dispatches WHERE charged_at > p_now OR charged_at IS NOT NULL AND not_dispatched)
      OR (SELECT count(*) FROM reserves) > 100000 OR (SELECT count(*) FROM dispatches) > 100000
      OR EXISTS (SELECT FROM reserves GROUP BY id HAVING count(*) > 1)
      OR EXISTS (
        -- A relevant dispatch identity must agree even with copies that would otherwise age out.
        SELECT FROM dispatches d JOIN raw_dispatches copy USING (id)
        WHERE (d.reserve, d.dispatched_at, d.charged_at, d.not_dispatched) IS DISTINCT FROM
          (copy.reserve, copy.dispatched_at, copy.charged_at, copy.not_dispatched)
      )
      OR EXISTS (SELECT FROM reserves r JOIN debits d ON d.reserve = r.id WHERE r.requests < d.used)
    THEN NULL ELSE jsonb_build_object(
      'coverageObservedAt', berth_request_activity.iso(covered_at),
      'dispatches', COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'reserve', reserve, 'dispatchedAt', berth_request_activity.iso(dispatched_at),
        'notDispatched', CASE WHEN not_dispatched THEN true END
      )) || jsonb_build_object('chargedAt', berth_request_activity.iso(charged_at))) FROM dispatches), '[]'::jsonb),
      'activeReserves', COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'requests', requests, 'kind', kind))) FROM reserves), '[]'::jsonb)
    ) END INTO result;
  RETURN result;
END
$$;

-- The bridge records a bounded result for the exact durable read. An unqualified result never proves a charge.
CREATE FUNCTION berth_setup_control.record_oci_verification_read(
  p_tenancy text, p_authority text, p_window uuid, p_attempt uuid, p_receipt uuid, p_outcome text,
  p_charged_at timestamptz, p_receipt_digest text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
DECLARE
  now_at timestamptz;
  saved berth_setup_control.oci_read%ROWTYPE;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF current_setting('transaction_isolation') <> 'read committed'
    OR p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
  THEN RETURN 'unavailable'; END IF;
  SELECT r.* INTO saved FROM berth_setup_control.oci_read r
  JOIN berth_setup_control.oci_window w ON w.id = r.window_id
  WHERE (w.tenancy, w.id, w.attempt, r.id) = (p_tenancy, p_window, p_attempt, p_receipt);
  IF NOT FOUND THEN RETURN 'unavailable'; END IF;
  now_at := clock_timestamp();
  IF p_outcome IS NULL OR p_outcome NOT IN ('ok', 'failed', 'unknown')
    OR (p_outcome IN ('ok', 'failed') AND (p_receipt_digest IS NULL OR p_receipt_digest !~ '^[0-9a-f]{64}$'
      OR p_charged_at IS NULL OR NOT isfinite(p_charged_at) OR p_charged_at NOT BETWEEN saved.dispatched_at AND now_at))
    OR (p_outcome = 'unknown' AND (p_charged_at IS NOT NULL OR p_receipt_digest IS NOT NULL))
    OR saved.not_dispatched
  THEN RETURN 'invalid-result'; END IF;
  IF saved.outcome IS NOT NULL AND NOT (saved.outcome = 'unknown' AND p_outcome IN ('ok', 'failed')) THEN
    RETURN CASE WHEN (saved.outcome, saved.receipt_digest) IS NOT DISTINCT FROM (p_outcome, p_receipt_digest)
      AND (p_outcome = 'unknown' OR saved.charged_at = date_trunc('milliseconds', p_charged_at))
      THEN 'recorded' ELSE 'result-conflict' END;
  END IF;
  IF EXISTS (
    SELECT FROM berth_setup_control.oci_read r JOIN berth_setup_control.oci_window w ON w.id = r.window_id
    WHERE w.tenancy = p_tenancy AND r.receipt_digest = p_receipt_digest AND r.id <> p_receipt
  ) THEN RETURN 'result-conflict'; END IF;
  IF saved.charged_at IS NOT NULL AND p_charged_at IS NOT NULL
    AND saved.charged_at <> date_trunc('milliseconds', p_charged_at) THEN RETURN 'result-conflict'; END IF;
  now_at := clock_timestamp();
  UPDATE berth_setup_control.oci_read SET settled_at = COALESCE(settled_at, now_at), outcome = p_outcome,
    charged_at = COALESCE(charged_at, date_trunc('milliseconds', p_charged_at)), receipt_digest = p_receipt_digest,
    resolved_at = COALESCE(resolved_at, CASE WHEN p_charged_at IS NOT NULL THEN now_at END)
  WHERE id = p_receipt;
  IF p_outcome <> 'ok' OR now_at >= saved.deadline THEN
    UPDATE berth_setup_control.oci_window SET sealed_at = now_at WHERE id = p_window AND sealed_at IS NULL;
  ELSIF saved.step = 'verify-buckets' AND saved.outcome IS NULL THEN
    -- This permit already required a successful namespace receipt. Commit the proof with the final receipt.
    UPDATE berth_setup_control.oci_window w
    SET compartment = saved.compartment, sealed_at = now_at, verified_at = now_at
    FROM berth_request_activity.authority a
    WHERE w.id = p_window AND w.sealed_at IS NULL AND w.deadline > now_at
      AND a.tenancy = w.tenancy AND a.held AND a.hold_transaction = w.hold_transaction;
  END IF;
  RETURN 'recorded';
END $$;

-- Fence all future claims without reconciling any recorded possible send.
CREATE FUNCTION berth_setup_control.seal_oci_verification(
  p_tenancy text, p_authority text, p_window uuid, p_attempt uuid
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
  THEN RETURN 'unavailable'; END IF;
  UPDATE berth_setup_control.oci_window SET sealed_at = COALESCE(sealed_at, clock_timestamp())
  WHERE (tenancy, id, attempt) = (p_tenancy, p_window, p_attempt);
  RETURN CASE WHEN FOUND THEN 'sealed' ELSE 'unavailable' END;
END $$;

-- Report the saved completion independently of how long the client took to acknowledge it.
CREATE FUNCTION berth_setup_control.finish_oci_verification(
  p_tenancy text, p_authority text, p_window uuid, p_attempt uuid
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
DECLARE
  saved berth_setup_control.oci_window%ROWTYPE;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF current_setting('transaction_isolation') <> 'read committed'
    OR p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
  THEN RETURN 'unavailable'; END IF;
  SELECT * INTO saved FROM berth_setup_control.oci_window
    WHERE (tenancy, id, attempt) = (p_tenancy, p_window, p_attempt);
  IF NOT FOUND THEN RETURN 'unavailable'; END IF;
  IF saved.verified_at IS NOT NULL THEN RETURN 'verified'; END IF;
  IF saved.sealed_at IS NOT NULL OR clock_timestamp() >= saved.deadline OR NOT EXISTS (
    SELECT FROM berth_request_activity.authority WHERE tenancy = p_tenancy AND held AND hold_transaction = saved.hold_transaction
  ) THEN RETURN 'unavailable'; END IF;
  RETURN 'verification-incomplete';
END $$;

-- A seal and a subsequent explicit owner observation are both needed to release in-flight authority.
CREATE FUNCTION berth_setup_control.drain_oci_verification(
  p_tenancy text, p_authority text, p_window uuid, p_checked_at timestamptz, p_checks jsonb
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
DECLARE
  now_at timestamptz;
  saved berth_setup_control.oci_window%ROWTYPE;
  current_hold timestamptz;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF current_setting('transaction_isolation') <> 'read committed'
    OR p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
  THEN RETURN 'unavailable'; END IF;
  SELECT * INTO saved FROM berth_setup_control.oci_window WHERE (tenancy, id) = (p_tenancy, p_window);
  IF NOT FOUND THEN RETURN 'unavailable'; END IF;
  IF saved.drained_at IS NOT NULL THEN RETURN 'drained'; END IF;
  now_at := clock_timestamp();
  SELECT held_at INTO current_hold FROM berth_request_activity.authority WHERE tenancy = p_tenancy AND held;
  IF current_hold IS NULL OR saved.sealed_at IS NULL
    OR NOT berth_setup_control.oci_drain_evidence(p_tenancy, GREATEST(current_hold, saved.sealed_at), p_checked_at, p_checks, now_at)
    OR EXISTS (
      SELECT FROM berth_setup_control.oci_read WHERE window_id = p_window
        AND deadline > p_checked_at AND (resolved_at IS NULL OR resolved_at > p_checked_at)
    )
  THEN RETURN 'drain-required'; END IF;
  UPDATE berth_setup_control.oci_window SET drained_at = p_checked_at WHERE id = p_window;
  RETURN 'drained';
END $$;

-- Reconcile only the specified debit. A possible send never turns into no-send merely because it expired.
CREATE FUNCTION berth_setup_control.resolve_oci_verification_read(
  p_tenancy text, p_authority text, p_window uuid, p_receipt uuid, p_charged_at timestamptz, p_not_dispatched boolean
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' AS $$
DECLARE
  saved berth_setup_control.oci_read%ROWTYPE;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF p_authority IS NULL OR p_authority IS DISTINCT FROM berth_setup_control.authority(p_tenancy)
  THEN RETURN 'unavailable'; END IF;
  SELECT r.* INTO saved FROM berth_setup_control.oci_read r
  JOIN berth_setup_control.oci_window w ON w.id = r.window_id
  WHERE (w.tenancy, w.id, r.id) = (p_tenancy, p_window, p_receipt) AND w.sealed_at IS NOT NULL;
  IF NOT FOUND THEN RETURN 'unavailable'; END IF;
  IF p_not_dispatched IS NULL OR (p_charged_at IS NULL) <> p_not_dispatched
    OR (p_charged_at IS NOT NULL AND (NOT isfinite(p_charged_at)
      OR p_charged_at NOT BETWEEN saved.dispatched_at AND clock_timestamp()))
  THEN RETURN 'invalid-result'; END IF;
  IF saved.charged_at IS NOT NULL OR saved.not_dispatched THEN
    RETURN CASE WHEN (saved.charged_at, saved.not_dispatched)
      IS NOT DISTINCT FROM (date_trunc('milliseconds', p_charged_at), p_not_dispatched)
      THEN 'recorded' ELSE 'result-conflict' END;
  END IF;
  UPDATE berth_setup_control.oci_read
  SET charged_at = date_trunc('milliseconds', p_charged_at), not_dispatched = p_not_dispatched,
    resolved_at = clock_timestamp() WHERE id = p_receipt;
  RETURN 'recorded';
END $$;

-- Keep one owner attestation entry point and preserve its privileges and checks.
CREATE OR REPLACE FUNCTION berth_request_activity.attest(p_tenancy text, p_checked_at timestamptz, p_checks jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE now_at timestamptz;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF current_setting('transaction_isolation') <> 'read committed' OR EXISTS (
    SELECT FROM berth_setup_control.oci_window
    WHERE tenancy = p_tenancy AND (drained_at IS NULL OR drained_at > p_checked_at)
  ) THEN RAISE EXCEPTION 'OCI Setup verification must be sealed and drained'; END IF;
  now_at := clock_timestamp();
  IF p_checked_at IS NULL OR NOT isfinite(p_checked_at)
     OR p_checked_at NOT BETWEEN now_at - interval '15 minutes' AND now_at
     OR p_checks IS DISTINCT FROM '{"hostedTriggersStopped":true,"queuedDeliveriesDrained":true,
       "executorRoutesStopped":true,"retryChecksStopped":true,"continuationsStopped":true,
       "ownerRunsStopped":true,"inventoryComplete":true,"reservesVerified":true}'::jsonb
     OR berth_request_activity.facts(p_tenancy, date_trunc('milliseconds', now_at)) IS NULL
  THEN RAISE EXCEPTION 'Cutover evidence incomplete'; END IF;
  IF NOT berth_request_activity.owner_evidence_current(p_tenancy, p_checked_at)
  THEN RAISE EXCEPTION 'Attestation predates current request activity evidence'; END IF;
  UPDATE berth_request_activity.authority SET held = false, attested_at = p_checked_at, checks = p_checks
    WHERE tenancy = p_tenancy AND p_checked_at >= held_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'Attestation predates the admission hold'; END IF;
END
$$;

-- Proof stays valid for fifteen minutes from successful verification, independently of dispatch deadlines.
CREATE FUNCTION berth_setup_control.oci_verification_proof(
  p_tenancy text, p_authority text, p_window uuid, p_attempt uuid
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('tenancy', w.tenancy, 'region', b.region, 'namespace', b.namespace,
    'compartment', w.compartment, 'authority', p_authority, 'window', w.id, 'attempt', w.attempt,
    'intent', w.intent, 'candidate', w.candidate, 'credentialVersion', w.credential_version,
    'expectedRevision', w.expected_revision, 'hold', w.hold_transaction::text, 'heldAt', berth_request_activity.iso(w.held_at),
    'verifiedAt', berth_request_activity.iso(w.verified_at),
    'expiresAt', berth_request_activity.iso(w.verified_at + interval '15 minutes'),
    'reattested', COALESCE(NOT a.held AND a.attested_at >= w.drained_at, false))
  FROM berth_setup_control.oci_window w
  JOIN berth_setup_control.oci_binding b ON b.tenancy = w.tenancy
  JOIN berth_request_activity.authority a ON a.tenancy = w.tenancy AND a.held_at = w.held_at
  WHERE (w.tenancy, w.id, w.attempt) = (p_tenancy, p_window, p_attempt) AND w.verified_at IS NOT NULL
    AND p_authority = berth_setup_control.authority(p_tenancy)
    AND current_setting('transaction_isolation') = 'read committed'
    AND statement_timestamp() < w.verified_at + interval '15 minutes'
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA berth_setup_control FROM PUBLIC;
GRANT USAGE ON SCHEMA berth_setup_control TO berth_setup_verification;
GRANT EXECUTE ON FUNCTION berth_setup_control.claim_oci_verification_read(text,text,uuid,uuid,text,text),
  berth_setup_control.record_oci_verification_read(text,text,uuid,uuid,uuid,text,timestamptz,text),
  berth_setup_control.seal_oci_verification(text,text,uuid,uuid),
  berth_setup_control.finish_oci_verification(text,text,uuid,uuid),
  berth_setup_control.oci_verification_proof(text,text,uuid,uuid)
  TO berth_setup_verification;
COMMIT;
