-- Disposable D1 fixture ledger. No hosted migration or cloud authority.
BEGIN;

CREATE ROLE berth_d1_executor NOLOGIN NOINHERIT;
CREATE ROLE berth_d1_owner_evidence NOLOGIN NOINHERIT;
CREATE SCHEMA berth_d1;
REVOKE ALL ON SCHEMA berth_d1 FROM PUBLIC;
GRANT USAGE ON SCHEMA berth_d1 TO berth_d1_executor, berth_d1_owner_evidence;

CREATE TABLE berth_d1.operation (
  id uuid PRIMARY KEY,
  provisioning_id uuid UNIQUE REFERENCES berth_d1.operation (id),
  account_id text NOT NULL CHECK (account_id ~ '^[0-9a-f]{32}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 128 AND name = btrim(name) AND name !~ '[[:cntrl:]]'),
  opens_at timestamptz NOT NULL,
  closes_at timestamptz NOT NULL,
  authorized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_limit integer NOT NULL CHECK (request_limit BETWEEN 2 AND 3),
  request_count integer NOT NULL DEFAULT 0 CHECK (request_count BETWEEN 0 AND request_limit),
  dispatch_id uuid UNIQUE,
  outcome text NOT NULL DEFAULT 'active' CHECK (outcome IN ('active', 'succeeded', 'failed', 'needs-reconciliation')),
  reason text,
  settled_at timestamptz,
  acknowledged_at timestamptz,
  ownership jsonb,
  create_evidence jsonb,
  emptiness jsonb,
  owner_evidence jsonb,
  CHECK ((provisioning_id IS NULL) = (emptiness IS NULL)),
  CHECK (opens_at < closes_at AND closes_at <= opens_at + interval '15 minutes'),
  CHECK (provisioning_id IS NULL OR provisioning_id <> id)
);

-- One approved empty and unbound database for the lifetime of this fixture.
CREATE UNIQUE INDEX one_provisioning ON berth_d1.operation ((true)) WHERE provisioning_id IS NULL;

CREATE TABLE berth_d1.request (
  operation_id uuid NOT NULL REFERENCES berth_d1.operation (id),
  ordinal integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('inventory', 'get', 'create', 'delete', 'reconcile-get')),
  reserved_at timestamptz NOT NULL,
  PRIMARY KEY (operation_id, ordinal),
  UNIQUE (operation_id, kind)
);

-- A native invocation is stable across retries and can be charged only once.
CREATE TABLE berth_d1.schedule_receipt (
  delivery_hash text PRIMARY KEY CHECK (delivery_hash ~ '^[0-9a-f]{64}$'),
  operation_id uuid NOT NULL REFERENCES berth_d1.operation (id),
  scheduled_at timestamptz NOT NULL
);
GRANT INSERT ON berth_d1.schedule_receipt TO berth_d1_executor;
GRANT SELECT (operation_id) ON berth_d1.schedule_receipt TO berth_d1_executor;

GRANT SELECT ON berth_d1.operation, berth_d1.request TO berth_d1_executor;
GRANT INSERT (id, provisioning_id, account_id, name, opens_at, closes_at, request_limit, emptiness)
  ON berth_d1.operation TO berth_d1_executor;
GRANT UPDATE (dispatch_id, request_count, outcome, reason, settled_at, ownership, acknowledged_at, create_evidence)
  ON berth_d1.operation TO berth_d1_executor;
GRANT INSERT ON berth_d1.request TO berth_d1_executor;

-- The fixture executor writes through the ledger adapter. Also reject direct
-- changes that would make an already charged or settled operation dispatchable.
CREATE FUNCTION berth_d1.preserve_ledger_progress() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $function$
BEGIN
  IF (OLD.dispatch_id IS NOT NULL AND NEW.dispatch_id IS DISTINCT FROM OLD.dispatch_id)
    OR NEW.request_count < OLD.request_count
    OR (OLD.outcome IN ('succeeded', 'failed') AND NEW.outcome IS DISTINCT FROM OLD.outcome)
    OR (OLD.outcome = 'needs-reconciliation' AND NEW.outcome = 'active')
  THEN RAISE check_violation USING MESSAGE = 'D1 ledger progress cannot be reversed'; END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION berth_d1.preserve_ledger_progress() FROM PUBLIC;
CREATE TRIGGER preserve_ledger_progress
  BEFORE UPDATE OF dispatch_id, request_count, outcome ON berth_d1.operation
  FOR EACH ROW EXECUTE FUNCTION berth_d1.preserve_ledger_progress();

-- Owner credentials expose no tables or executor actions. This closed routine
-- serializes admission with the executor and preserves its outcome and charges.
CREATE FUNCTION berth_d1.record_owner_removal(proof jsonb) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
DECLARE
  uuid_pattern constant text := '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';
  name_edge_whitespace constant text := U&'\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
  date_pattern constant text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$';
  approval berth_d1.operation%ROWTYPE;
  owned jsonb;
  manual jsonb := proof->'ownerApproval';
  emptiness jsonb := manual->'proof';
  ack jsonb := proof->'acknowledgment';
  listing jsonb := proof->'listing';
  databases jsonb := listing->'databases';
  acknowledged_at timestamptz;
  observed_at timestamptz;
  owner_opens timestamptz;
  owner_closes timestamptz;
  empty_observed timestamptz;
  exclusion_ends timestamptz;
BEGIN
  IF jsonb_typeof(proof) IS DISTINCT FROM 'object'
    OR octet_length(proof::text) > 16384
    OR proof->>'source' IS DISTINCT FROM 'synthetic-owner-cleanup'
    OR NOT coalesce(proof->>'teardownId' ~ uuid_pattern AND proof->>'instanceId' ~ uuid_pattern, false)
  THEN RETURN 'rejected'; END IF;

  SELECT * INTO approval FROM berth_d1.operation
  WHERE id = (proof->>'teardownId')::uuid AND provisioning_id = (proof->>'instanceId')::uuid
  FOR UPDATE;
  IF NOT FOUND THEN RETURN 'rejected'; END IF;
  IF approval.owner_evidence IS NOT NULL THEN
    IF approval.owner_evidence = proof THEN RETURN 'already-recorded'; END IF;
    RETURN 'rejected';
  END IF;

  SELECT ownership - 'source' INTO owned FROM berth_d1.operation WHERE id = approval.provisioning_id;
  IF approval.outcome = 'succeeded' OR owned IS NULL
    OR jsonb_typeof(manual) IS DISTINCT FROM 'object'
    OR jsonb_typeof(ack) IS DISTINCT FROM 'object'
    OR jsonb_typeof(listing) IS DISTINCT FROM 'object'
    OR jsonb_typeof(databases) IS DISTINCT FROM 'array'
  THEN RETURN 'rejected'; END IF;
  IF proof - ARRAY['source', 'teardownId', 'instanceId', 'ownerApproval', 'acknowledgment', 'listing'] <> '{}'::jsonb
    OR NOT coalesce(manual->>'id' ~ uuid_pattern, false)
    OR manual->>'id' IN (proof->>'instanceId', proof->>'teardownId')
    OR ack->'target' IS DISTINCT FROM owned
    OR listing - ARRAY['kind', 'scope', 'authenticated', 'accountId', 'observedAt', 'databases'] <> '{}'::jsonb
    OR listing->>'kind' IS DISTINCT FROM 'complete'
    OR listing->>'scope' IS DISTINCT FROM 'unfiltered-account'
    OR listing->'authenticated' IS DISTINCT FROM 'true'::jsonb
    OR listing->'accountId' IS DISTINCT FROM to_jsonb(approval.account_id)
    OR EXISTS (SELECT FROM (VALUES
        (ack->>'observedAt'), (listing->>'observedAt'), (manual->>'opensAt'), (manual->>'closesAt')
      ) AS evidence_date(value)
      WHERE value IS NULL OR value !~ date_pattern OR NOT pg_input_is_valid(value, 'timestamp with time zone'))
  THEN RETURN 'rejected'; END IF;

  acknowledged_at := (ack->>'observedAt')::timestamptz;
  observed_at := (listing->>'observedAt')::timestamptz;
  owner_opens := (manual->>'opensAt')::timestamptz;
  owner_closes := (manual->>'closesAt')::timestamptz;
  IF owner_opens >= owner_closes OR owner_closes > owner_opens + interval '15 minutes'
    OR observed_at <= acknowledged_at OR observed_at > clock_timestamp()
    OR observed_at < owner_opens OR observed_at >= owner_closes
    OR jsonb_array_length(databases) > 10
    OR EXISTS (SELECT FROM jsonb_array_elements(databases) AS d(entry)
      WHERE CASE WHEN jsonb_typeof(entry) = 'object' THEN
        entry - ARRAY['accountId', 'name', 'uuid'] <> '{}'::jsonb
        OR jsonb_typeof(entry->'accountId') IS DISTINCT FROM 'string'
        OR jsonb_typeof(entry->'uuid') IS DISTINCT FROM 'string'
        OR jsonb_typeof(entry->'name') IS DISTINCT FROM 'string'
        OR entry->>'accountId' IS DISTINCT FROM approval.account_id
        OR entry->>'uuid' !~ uuid_pattern
        OR entry->>'uuid' = owned->>'uuid'
        OR length(entry->>'name') + regexp_count(entry->>'name', U&'[\+010000-\+10FFFF]') NOT BETWEEN 1 AND 128
        OR entry->>'name' <> btrim(entry->>'name', name_edge_whitespace)
        OR entry->>'name' ~ U&'[\0001-\001F\007F]'
      ELSE true END)
    OR EXISTS (SELECT FROM jsonb_array_elements(databases) AS d(entry)
      GROUP BY entry->>'uuid' HAVING count(*) > 1)
    OR EXISTS (SELECT FROM jsonb_array_elements(databases) AS d(entry)
      GROUP BY entry->>'name' HAVING count(*) > 1)
  THEN RETURN 'rejected'; END IF;

  IF ack->>'kind' = 'retained-hosted-ack' THEN
    IF manual - ARRAY['id', 'opensAt', 'closesAt', 'requestLimit'] <> '{}'::jsonb
      OR manual->'requestLimit' IS DISTINCT FROM '1'::jsonb
      OR ack - ARRAY['kind', 'dispatchId', 'observedAt', 'target'] <> '{}'::jsonb
      OR approval.dispatch_id IS NULL
      OR ack->'dispatchId' IS DISTINCT FROM to_jsonb(approval.dispatch_id)
      OR acknowledged_at IS DISTINCT FROM date_trunc('milliseconds', approval.acknowledged_at)
      OR observed_at <= approval.closes_at
    THEN RETURN 'rejected'; END IF;
  ELSE
    IF jsonb_typeof(emptiness) IS DISTINCT FROM 'object' THEN RETURN 'rejected'; END IF;
    IF manual - ARRAY['id', 'opensAt', 'closesAt', 'requestLimit', 'proof'] <> '{}'::jsonb
      OR manual->'requestLimit' IS DISTINCT FROM '3'::jsonb
      OR emptiness - ARRAY['source', 'target', 'observedAt', 'writeExcludedUntil', 'empty', 'writeExcluded'] <> '{}'::jsonb
      OR emptiness->>'source' IS DISTINCT FROM 'synthetic-fixture'
      OR emptiness->'target' IS DISTINCT FROM owned
      OR emptiness->'empty' IS DISTINCT FROM 'true'::jsonb
      OR emptiness->'writeExcluded' IS DISTINCT FROM 'true'::jsonb
      OR ack - ARRAY['kind', 'id', 'observedAt', 'target'] <> '{}'::jsonb
      OR ack->>'kind' IS DISTINCT FROM 'owner-delete-acknowledged'
      OR NOT coalesce(ack->>'id' ~ uuid_pattern, false)
      OR EXISTS (SELECT FROM (VALUES (emptiness->>'observedAt'), (emptiness->>'writeExcludedUntil'))
        AS evidence_date(value)
        WHERE value IS NULL OR value !~ date_pattern OR NOT pg_input_is_valid(value, 'timestamp with time zone'))
    THEN RETURN 'rejected'; END IF;
    empty_observed := (emptiness->>'observedAt')::timestamptz;
    exclusion_ends := (emptiness->>'writeExcludedUntil')::timestamptz;
    IF empty_observed < date_trunc('milliseconds', approval.authorized_at)
      OR exclusion_ends < owner_closes
      OR acknowledged_at < greatest(owner_opens, empty_observed)
      OR observed_at > acknowledged_at + interval '5 minutes'
    THEN RETURN 'rejected'; END IF;
  END IF;

  UPDATE berth_d1.operation SET owner_evidence = proof WHERE id = approval.id;
  RETURN 'recorded';
END;
$function$;
REVOKE ALL ON FUNCTION berth_d1.record_owner_removal(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION berth_d1.record_owner_removal(jsonb) TO berth_d1_owner_evidence;
COMMIT;
