-- Owner-controlled inventory and cutover, with separate importer and runtime entry points.
BEGIN;
CREATE ROLE berth_request_importer NOLOGIN NOINHERIT;
SET LOCAL ROLE neondb_owner;
DO $$ BEGIN
  IF current_database() <> 'neondb' THEN RAISE EXCEPTION 'Expected dedicated database'; END IF;
END $$;
CREATE SCHEMA berth_request_activity;
REVOKE ALL ON SCHEMA berth_request_activity FROM PUBLIC;

CREATE TABLE berth_request_activity.authority (
  tenancy text PRIMARY KEY CHECK (tenancy ~ '^ocid1\.tenancy\.oc1\.\.[A-Za-z0-9]{1,128}$'),
  held_at timestamptz NOT NULL,
  held boolean NOT NULL DEFAULT true,
  attested_at timestamptz,
  checks jsonb
);
CREATE TABLE berth_request_activity.source (
  tenancy text NOT NULL REFERENCES berth_request_activity.authority,
  id text NOT NULL CHECK (id ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  kind text NOT NULL CHECK (kind IN ('retained', 'local-trial', 'synthetic')),
  closed_at timestamptz,
  correction_revision bigint,
  correction_fingerprint bytea,
  PRIMARY KEY (tenancy, id)
);
CREATE UNIQUE INDEX one_local_trial_source ON berth_request_activity.source ((true))
  WHERE kind = 'local-trial';

CREATE TABLE berth_request_activity.revision (
  tenancy text NOT NULL,
  source text NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  observed_at timestamptz NOT NULL,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  fingerprint bytea NOT NULL,
  conflicting boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenancy, source),
  FOREIGN KEY (tenancy, source) REFERENCES berth_request_activity.source
);
CREATE TABLE berth_request_activity.dispatch (
  tenancy text NOT NULL,
  source text NOT NULL,
  id text NOT NULL CHECK (id ~ '^[A-Za-z0-9_-]{1,128}$'),
  reserve text CHECK (reserve ~ '^[A-Za-z0-9_-]{1,128}$'),
  dispatched_at timestamptz NOT NULL,
  charged_at timestamptz,
  not_dispatched boolean NOT NULL,
  PRIMARY KEY (tenancy, source, id),
  FOREIGN KEY (tenancy, source) REFERENCES berth_request_activity.revision,
  CHECK (charged_at IS NULL OR (charged_at >= dispatched_at AND NOT not_dispatched))
);
CREATE TABLE berth_request_activity.reserve (
  tenancy text NOT NULL,
  source text NOT NULL,
  id text NOT NULL CHECK (id ~ '^[A-Za-z0-9_-]{1,128}$'),
  requests integer NOT NULL CHECK (requests BETWEEN 1 AND 50000),
  kind text CHECK (kind IN ('cleanup', 'other')),
  PRIMARY KEY (tenancy, source, id),
  FOREIGN KEY (tenancy, source) REFERENCES berth_request_activity.revision
);

CREATE TABLE berth_request_activity.local_resolution (
  tenancy text NOT NULL REFERENCES berth_request_activity.authority,
  id text NOT NULL,
  charged_at timestamptz,
  not_dispatched boolean NOT NULL,
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (tenancy, id),
  CHECK ((charged_at IS NULL) = not_dispatched)
);

-- Match the managed reservation lock, including operations on an unconfigured tenancy.
CREATE FUNCTION berth_request_activity.lock_tenancy(p_tenancy text)
RETURNS void LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(p_tenancy, 175778))
$$;

CREATE FUNCTION berth_request_activity.hold(p_tenancy text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  INSERT INTO berth_request_activity.authority (tenancy, held_at)
    VALUES (p_tenancy, clock_timestamp())
    ON CONFLICT (tenancy) DO UPDATE SET held_at = EXCLUDED.held_at, held = true;
END
$$;

-- An inventory change requires a new owner attestation. Source aliases are permanent.
CREATE FUNCTION berth_request_activity.register(p_tenancy text, p_source text, p_kind text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE prior text;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  SELECT kind INTO prior FROM berth_request_activity.source WHERE (tenancy, id) = (p_tenancy, p_source);
  IF FOUND THEN
    IF prior IS DISTINCT FROM p_kind THEN RAISE EXCEPTION 'Source classification is immutable'; END IF;
    RETURN;
  END IF;
  PERFORM berth_request_activity.hold(p_tenancy);
  IF (SELECT count(*) FROM berth_request_activity.source WHERE tenancy = p_tenancy) >= 128 THEN
    RAISE EXCEPTION 'Request source limit reached';
  END IF;
  INSERT INTO berth_request_activity.source (tenancy, id, kind) VALUES (p_tenancy, p_source, p_kind);
END
$$;

-- Bind an owner correction to one exact revision without retaining private evidence.
CREATE FUNCTION berth_request_activity.fingerprint(
  p_observed_at timestamptz, p_dispatches jsonb, p_reserves jsonb
) RETURNS bytea LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp SET timezone = 'UTC' AS $$
  SELECT sha256(convert_to(jsonb_build_array(date_trunc('milliseconds', p_observed_at),
    (SELECT jsonb_agg(value ORDER BY value) FROM jsonb_array_elements(p_dispatches)),
    (SELECT jsonb_agg(value ORDER BY value) FROM jsonb_array_elements(p_reserves))
  )::text, 'UTF8'))
$$;

CREATE FUNCTION berth_request_activity.authorize_correction(
  p_tenancy text, p_source text, p_revision bigint, p_observed_at timestamptz,
  p_dispatches jsonb, p_reserves jsonb
) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  UPDATE berth_request_activity.source SET correction_revision = p_revision,
      correction_fingerprint = berth_request_activity.fingerprint(p_observed_at, p_dispatches, p_reserves)
    WHERE (tenancy, id) = (p_tenancy, p_source) AND kind = 'retained' AND closed_at IS NULL
      AND p_revision > (SELECT revision FROM berth_request_activity.revision
        WHERE (tenancy, source) = (p_tenancy, p_source));
  IF NOT FOUND THEN RAISE EXCEPTION 'No replaceable evidence revision'; END IF;
END
$$;

CREATE TYPE berth_request_activity.dispatch_input AS (
  id text, reserve text, "dispatchedAt" timestamptz, "chargedAt" timestamptz, "notDispatched" boolean
);
CREATE TYPE berth_request_activity.reserve_input AS (id text, requests integer, kind text);
REVOKE ALL ON TYPE berth_request_activity.dispatch_input, berth_request_activity.reserve_input FROM PUBLIC;

-- The importer can replace a complete normalized snapshot, under the owner inventory and hold lock.
CREATE FUNCTION berth_request_activity.publish(
  p_tenancy text, p_source text, p_revision bigint, p_observed_at timestamptz,
  p_dispatches jsonb, p_reserves jsonb
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET lock_timeout = '1500ms' SET timezone = 'UTC' AS $$
DECLARE
  prior berth_request_activity.revision%ROWTYPE;
  fingerprint bytea;
  clashes boolean;
  correction boolean;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF NOT EXISTS (
    SELECT FROM berth_request_activity.source
    WHERE (tenancy, id) = (p_tenancy, p_source) AND kind = 'retained' AND closed_at IS NULL
  ) THEN RAISE EXCEPTION 'Source does not accept imports'; END IF;
  IF p_revision IS NULL OR p_revision <= 0 OR p_observed_at IS NULL OR NOT isfinite(p_observed_at)
     OR p_observed_at > clock_timestamp()
     OR jsonb_typeof(p_dispatches) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_reserves) IS DISTINCT FROM 'array'
     OR octet_length(p_dispatches::text) + octet_length(p_reserves::text) > 16000000 THEN
    RAISE EXCEPTION 'Invalid request activity revision';
  END IF;
  IF jsonb_array_length(p_dispatches) > 100000 OR jsonb_array_length(p_reserves) > 100000 THEN
    RAISE EXCEPTION 'Request activity revision exceeds its bounds';
  END IF;
  p_observed_at := date_trunc('milliseconds', p_observed_at);
  SELECT * INTO prior FROM berth_request_activity.revision WHERE (tenancy, source) = (p_tenancy, p_source);
  IF prior.revision > p_revision THEN RETURN 'superseded'; END IF;

  fingerprint := berth_request_activity.fingerprint(p_observed_at, p_dispatches, p_reserves);
  IF prior.revision = p_revision THEN
    IF prior.fingerprint = fingerprint AND NOT prior.conflicting THEN RETURN 'replayed'; END IF;
    UPDATE berth_request_activity.revision SET conflicting = true
      WHERE (tenancy, source) = (p_tenancy, p_source);
    RETURN 'conflicting';
  END IF;
  IF prior.observed_at > p_observed_at THEN RAISE EXCEPTION 'Observation watermark moved backward'; END IF;

  -- Normalize times and identify conflicts before replacing the prior snapshot.
  SELECT EXISTS (
    SELECT FROM jsonb_populate_recordset(NULL::berth_request_activity.dispatch_input, p_dispatches) d
    GROUP BY id HAVING count(DISTINCT (reserve, "dispatchedAt", "chargedAt", COALESCE("notDispatched", false))) > 1
  ) OR EXISTS (
    SELECT FROM jsonb_populate_recordset(NULL::berth_request_activity.reserve_input, p_reserves) r
    GROUP BY id HAVING count(DISTINCT (requests, kind)) > 1
  ) INTO clashes;
  IF EXISTS (
    SELECT FROM jsonb_populate_recordset(NULL::berth_request_activity.dispatch_input, p_dispatches) d
    WHERE id IS NULL OR id !~ '^[A-Za-z0-9_-]{1,128}$'
      OR reserve !~ '^[A-Za-z0-9_-]{1,128}$'
      OR "dispatchedAt" IS NULL OR NOT isfinite("dispatchedAt") OR "dispatchedAt" > p_observed_at
      OR NOT isfinite("chargedAt") OR "chargedAt" NOT BETWEEN "dispatchedAt" AND p_observed_at
      OR "notDispatched" IS TRUE AND "chargedAt" IS NOT NULL
  ) OR EXISTS (
    SELECT FROM jsonb_populate_recordset(NULL::berth_request_activity.reserve_input, p_reserves) r
    WHERE id IS NULL OR id !~ '^[A-Za-z0-9_-]{1,128}$'
      OR requests IS NULL OR requests NOT BETWEEN 1 AND 50000 OR kind NOT IN ('cleanup', 'other')
  ) THEN RAISE EXCEPTION 'Invalid normalized request facts'; END IF;

  -- Carry prior uncertainty, current-month charges and debits against a still-held reserve.
  IF EXISTS (
    WITH active AS MATERIALIZED (
      SELECT id FROM jsonb_populate_recordset(NULL::berth_request_activity.reserve_input, p_reserves) r
      UNION
      SELECT id FROM berth_request_activity.reserve WHERE tenancy = p_tenancy AND source <> p_source
      UNION
      SELECT id FROM berth_request_activity.legacy(p_tenancy, p_observed_at) WHERE requests IS NOT NULL
    )
    SELECT FROM berth_request_activity.dispatch d WHERE (d.tenancy, d.source) = (p_tenancy, p_source)
      AND (d.charged_at IS NULL AND NOT d.not_dispatched
        OR d.charged_at >= date_trunc('month', p_observed_at, 'UTC')
        OR d.reserve IN (SELECT id FROM active))
      AND NOT EXISTS (
        SELECT FROM jsonb_populate_recordset(NULL::berth_request_activity.dispatch_input, p_dispatches) replacement
        WHERE replacement.id = d.id
      )
  ) THEN RAISE EXCEPTION 'Revision omitted retained request activity'; END IF;

  SELECT correction_revision = p_revision AND correction_fingerprint = fingerprint INTO correction
    FROM berth_request_activity.source WHERE (tenancy, id) = (p_tenancy, p_source);
  IF correction IS NOT TRUE AND NOT clashes AND (
    EXISTS (
      SELECT FROM berth_request_activity.dispatch d
      JOIN jsonb_populate_recordset(NULL::berth_request_activity.dispatch_input, p_dispatches) replacement USING (id)
      WHERE (d.tenancy, d.source) = (p_tenancy, p_source)
        AND (d.reserve, d.dispatched_at, d.charged_at, d.not_dispatched) IS DISTINCT FROM
          (replacement.reserve, replacement."dispatchedAt", replacement."chargedAt",
            COALESCE(replacement."notDispatched", false))
    ) OR EXISTS (
      SELECT FROM berth_request_activity.reserve r
      WHERE (r.tenancy, r.source) = (p_tenancy, p_source) AND NOT EXISTS (
        SELECT FROM jsonb_populate_recordset(NULL::berth_request_activity.reserve_input, p_reserves) replacement
        WHERE replacement.id = r.id AND (replacement.requests, replacement.kind)
          IS NOT DISTINCT FROM (r.requests, r.kind))
    )
  ) THEN RAISE EXCEPTION 'Evidence correction requires owner authorization'; END IF;

  INSERT INTO berth_request_activity.revision (tenancy, source, revision, observed_at, fingerprint, conflicting)
    VALUES (p_tenancy, p_source, p_revision, p_observed_at, fingerprint, clashes)
    ON CONFLICT (tenancy, source) DO UPDATE SET revision = EXCLUDED.revision, observed_at = EXCLUDED.observed_at,
      published_at = EXCLUDED.published_at, fingerprint = EXCLUDED.fingerprint, conflicting = EXCLUDED.conflicting;
  IF clashes THEN RETURN 'conflicting'; END IF;
  UPDATE berth_request_activity.source SET correction_revision = NULL, correction_fingerprint = NULL
    WHERE (tenancy, id) = (p_tenancy, p_source) AND correction_revision <= p_revision;
  DELETE FROM berth_request_activity.dispatch WHERE (tenancy, source) = (p_tenancy, p_source);
  DELETE FROM berth_request_activity.reserve WHERE (tenancy, source) = (p_tenancy, p_source);
  INSERT INTO berth_request_activity.dispatch
    SELECT DISTINCT p_tenancy, p_source, id, reserve, "dispatchedAt", "chargedAt", COALESCE("notDispatched", false)
    FROM jsonb_populate_recordset(NULL::berth_request_activity.dispatch_input, p_dispatches) d;
  INSERT INTO berth_request_activity.reserve
    SELECT DISTINCT p_tenancy, p_source, id, requests, kind
    FROM jsonb_populate_recordset(NULL::berth_request_activity.reserve_input, p_reserves) r;
  RETURN 'published';
END
$$;

-- Closure ages out the freshness requirement only after all unsettled calls and capacity are resolved.
CREATE FUNCTION berth_request_activity.close_source(p_tenancy text, p_source text, p_revision bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  IF NOT EXISTS (
    SELECT FROM berth_request_activity.revision
    WHERE (tenancy, source, revision) = (p_tenancy, p_source, p_revision) AND NOT conflicting
  ) OR EXISTS (
    SELECT FROM berth_request_activity.dispatch
    WHERE (tenancy, source) = (p_tenancy, p_source) AND charged_at IS NULL AND NOT not_dispatched
  ) OR EXISTS (
    SELECT FROM berth_request_activity.reserve WHERE (tenancy, source) = (p_tenancy, p_source)
  ) THEN RAISE EXCEPTION 'Unresolved or missing source evidence'; END IF;
  UPDATE berth_request_activity.source SET closed_at = COALESCE(closed_at, clock_timestamp())
    WHERE (tenancy, id) = (p_tenancy, p_source) AND kind = 'retained';
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown retained source'; END IF;
END
$$;

-- Discovering activity in a closed source requires a new hold and owner attestation.
CREATE FUNCTION berth_request_activity.reopen_source(p_tenancy text, p_source text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  UPDATE berth_request_activity.source SET closed_at = NULL
    WHERE (tenancy, id) = (p_tenancy, p_source) AND closed_at IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Source is not closed'; END IF;
  PERFORM berth_request_activity.hold(p_tenancy);
END
$$;

CREATE FUNCTION berth_request_activity.iso(p_time timestamptz)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT to_char(p_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- Original ledger UUIDs stay private. A copied ledger emits the same opaque identities.
CREATE FUNCTION berth_request_activity.legacy_identity(p_identity text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT encode(sha256(convert_to(p_identity, 'UTF8')), 'hex')
$$;

-- Legacy reservations and Retry counters contain possible sends, with no confirmed charge time.
CREATE FUNCTION berth_request_activity.legacy(p_tenancy text, p_now timestamptz)
RETURNS TABLE (
  id text, reserve text, dispatched_at timestamptz, not_dispatched boolean, requests integer, kind text
) LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM berth_request_activity.source s WHERE s.tenancy = p_tenancy AND s.kind = 'local-trial')
  THEN RETURN; END IF;
  IF to_regclass('berth_ledger.trials') IS NULL OR to_regclass('berth_ledger.requests') IS NULL
     OR to_regclass('berth_executor.admission') IS NULL OR to_regclass('berth_retry.reconciliations') IS NULL
     OR to_regclass('berth_retry.original_window_checks') IS NULL THEN
    RETURN NEXT;
    RETURN;
  END IF;
  RETURN QUERY EXECUTE $ledger$
    WITH trials AS MATERIALIZED (
      SELECT operation, expires_at, normal_used, cleanup_used, outcome, retry_slot_released
      FROM berth_ledger.trials
    ), checks AS MATERIALIZED (
      SELECT operation, claim, scope, started_at, used FROM berth_retry.reconciliations
      UNION
      SELECT operation, claim, scope, started_at, used FROM berth_retry.original_window_checks
    ), calls AS MATERIALIZED (
      SELECT 'legacy-request-' || berth_request_activity.legacy_identity(q.id::text) AS id,
        'legacy-' || q.meter || '-' || berth_request_activity.legacy_identity(q.operation::text) AS reserve, q.operation, q.meter,
        date_trunc('milliseconds', q.reserved_at) AS dispatched_at,
        COALESCE(q.basis = 'not-dispatched', false) AS not_dispatched
      FROM berth_ledger.requests q WHERE q.meter IN ('normal', 'cleanup')
      UNION ALL
      SELECT 'legacy-retry-' || berth_request_activity.legacy_identity(c.operation || ':' || c.claim || ':' || ordinal),
        CASE WHEN c.scope = 'original-window' THEN 'legacy-normal-' || berth_request_activity.legacy_identity(c.operation::text) END,
        c.operation, CASE WHEN c.scope = 'original-window' THEN 'normal' END,
        date_trunc('milliseconds', c.started_at), false
      FROM checks c CROSS JOIN LATERAL generate_series(1, c.used) AS probes(ordinal)
      WHERE c.used > 0
    ), valid AS (
      SELECT NOT EXISTS (
        SELECT FROM berth_executor.admission a
        WHERE a.binding ? 'tenancy' AND a.binding->>'tenancy' IS DISTINCT FROM $1
      ) AND NOT EXISTS (
        SELECT FROM checks GROUP BY operation, claim HAVING count(*) > 1
      ) AND NOT EXISTS (
        SELECT FROM calls WHERE NOT isfinite(dispatched_at) OR dispatched_at > $2
      ) AND NOT EXISTS (
        SELECT FROM trials t LEFT JOIN (
          SELECT operation, count(*) FILTER (WHERE meter = 'normal') AS normal,
            count(*) FILTER (WHERE meter = 'cleanup') AS cleanup
          FROM calls GROUP BY operation
        ) spent USING (operation)
        WHERE t.normal_used <> COALESCE(spent.normal, 0) OR t.cleanup_used <> COALESCE(spent.cleanup, 0)
      ) AS complete
    )
    SELECT NULL::text, NULL::text, NULL::timestamptz, NULL::boolean, NULL::integer, NULL::text
      FROM valid WHERE NOT complete
    UNION ALL
    SELECT id, reserve, dispatched_at, not_dispatched, NULL::integer, NULL::text FROM calls
    UNION ALL
    SELECT 'legacy-' || budget.meter || '-' || berth_request_activity.legacy_identity(operation::text), NULL, NULL, false,
      budget.requests, budget.kind
    FROM trials CROSS JOIN (VALUES ('normal', 160, 'other'), ('cleanup', 40, 'cleanup'))
      AS budget(meter, requests, kind)
    WHERE expires_at > $2 AND outcome IN ('active', 'needs-reconciliation') AND NOT retry_slot_released
    LIMIT 100001
  $ledger$ USING p_tenancy, p_now;
END
$$;

-- The owner may resolve a real retained fact using privately verified evidence.
CREATE FUNCTION berth_request_activity.resolve_local(
  p_tenancy text, p_id text, p_charged_at timestamptz, p_not_dispatched boolean
) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE now_at timestamptz;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  now_at := clock_timestamp();
  IF p_not_dispatched IS NULL OR (p_charged_at IS NULL) <> p_not_dispatched
    OR NOT EXISTS (
      SELECT FROM berth_request_activity.legacy(p_tenancy, date_trunc('milliseconds', now_at)) l
      WHERE l.id = p_id AND l.dispatched_at IS NOT NULL AND (
        p_not_dispatched OR NOT l.not_dispatched AND isfinite(p_charged_at)
          AND p_charged_at BETWEEN l.dispatched_at AND now_at
      )
    )
  THEN RAISE EXCEPTION 'Invalid local request resolution'; END IF;
  INSERT INTO berth_request_activity.local_resolution
    VALUES (p_tenancy, p_id, date_trunc('milliseconds', p_charged_at), p_not_dispatched, now_at)
    ON CONFLICT (tenancy, id) DO UPDATE SET charged_at = EXCLUDED.charged_at,
      not_dispatched = EXCLUDED.not_dispatched, observed_at = EXCLUDED.observed_at;
END
$$;

-- Every source is evaluated at its own watermark before equivalent observations are deduplicated.
CREATE FUNCTION berth_request_activity.facts(p_tenancy text, p_now timestamptz)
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
    LIMIT 100001
  ), raw_dispatches AS NOT MATERIALIZED (
    SELECT id, reserve, dispatched_at, charged_at, not_dispatched
    FROM berth_request_activity.dispatch WHERE tenancy = p_tenancy
    UNION ALL
    SELECT l.id, l.reserve, l.dispatched_at, c.charged_at, l.not_dispatched OR COALESCE(c.not_dispatched, false)
    FROM legacy l LEFT JOIN berth_request_activity.local_resolution c ON (c.tenancy, c.id) = (p_tenancy, l.id)
    WHERE l.requests IS NULL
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

-- Only the owner can attest a fresh observation of all independent legacy dispatch paths and reserves.
CREATE FUNCTION berth_request_activity.attest(p_tenancy text, p_checked_at timestamptz, p_checks jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE now_at timestamptz;
BEGIN
  PERFORM berth_request_activity.lock_tenancy(p_tenancy);
  now_at := clock_timestamp();
  IF p_checked_at IS NULL OR NOT isfinite(p_checked_at)
     OR p_checked_at NOT BETWEEN now_at - interval '15 minutes' AND now_at
     OR p_checks IS DISTINCT FROM '{"hostedTriggersStopped":true,"queuedDeliveriesDrained":true,
       "executorRoutesStopped":true,"retryChecksStopped":true,"continuationsStopped":true,
       "ownerRunsStopped":true,"inventoryComplete":true,"reservesVerified":true}'::jsonb
     OR berth_request_activity.facts(p_tenancy, date_trunc('milliseconds', now_at)) IS NULL
  THEN RAISE EXCEPTION 'Cutover evidence incomplete'; END IF;
  IF EXISTS (
    SELECT FROM berth_request_activity.revision WHERE tenancy = p_tenancy AND published_at > p_checked_at
  ) OR EXISTS (
    SELECT FROM berth_request_activity.source WHERE tenancy = p_tenancy AND closed_at > p_checked_at
  ) OR EXISTS (
    SELECT FROM berth_request_activity.local_resolution WHERE tenancy = p_tenancy AND observed_at > p_checked_at
  ) THEN RAISE EXCEPTION 'Attestation predates current request activity evidence'; END IF;
  UPDATE berth_request_activity.authority SET held = false, attested_at = p_checked_at, checks = p_checks
    WHERE tenancy = p_tenancy AND p_checked_at >= held_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'Attestation predates the admission hold'; END IF;
END
$$;

-- Independent reserve-backed managed paths need the owner gate even without a qualified OCI meter.
CREATE FUNCTION berth_request_activity.admission_open(p_tenancy text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM berth_request_activity.authority WHERE tenancy = p_tenancy AND NOT held AND attested_at >= held_at
  )
$$;

CREATE FUNCTION berth_request_activity.projection(p_tenancy text, p_now timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN berth_request_activity.admission_open(p_tenancy)
    AND p_now <= statement_timestamp() AND p_now > statement_timestamp() - interval '15 seconds'
    THEN berth_request_activity.facts(p_tenancy, p_now) END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA berth_request_activity FROM PUBLIC;
GRANT USAGE ON SCHEMA berth_request_activity TO berth_request_importer, berth_bucket_reader, berth_bucket_writer;
GRANT EXECUTE ON FUNCTION berth_request_activity.publish(text,text,bigint,timestamptz,jsonb,jsonb) TO berth_request_importer;
GRANT EXECUTE ON FUNCTION berth_request_activity.admission_open(text) TO berth_bucket_writer;
GRANT EXECUTE ON FUNCTION berth_request_activity.projection(text,timestamptz) TO berth_bucket_reader, berth_bucket_writer;
COMMIT;
