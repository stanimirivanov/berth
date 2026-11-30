-- Add the dedicated scheduler after installing the disposable D1 fixture ledger.
BEGIN;

CREATE ROLE berth_d1_scheduler NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA berth_d1 TO berth_d1_scheduler;

-- The scheduler may inspect the existence of removal evidence and the
-- operation associated with a receipt. Keep the underlying evidence private.
CREATE VIEW berth_d1.schedule_operation AS
SELECT id, provisioning_id, account_id, name, opens_at, closes_at, authorized_at,
  request_limit, request_count, dispatch_id, outcome, reason, settled_at,
  acknowledged_at, ownership, emptiness, owner_evidence IS NOT NULL AS owner_removal_recorded
FROM berth_d1.operation;
REVOKE ALL ON berth_d1.schedule_operation FROM PUBLIC;
GRANT SELECT (id, owner_removal_recorded) ON berth_d1.schedule_operation TO berth_d1_scheduler;
GRANT SELECT (operation_id) ON berth_d1.schedule_receipt TO berth_d1_scheduler;

-- Do this inside each write routine so every pooled statement checks the
-- effective login and privileges that apply to that statement. In a definer
-- routine, current_user is its owner, while session_user and role identify
-- the login and any SET ROLE performed by the caller.
CREATE FUNCTION berth_d1.scheduler_restricted() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $function$
WITH scheduler_routines (oid) AS (VALUES
  (to_regprocedure('berth_d1.begin_schedule(uuid,text,timestamptz,timestamptz,timestamptz)')),
  (to_regprocedure('berth_d1.reserve_schedule_request(uuid,uuid,text)')),
  (to_regprocedure('berth_d1.acknowledge_schedule_delete(uuid,uuid)')),
  (to_regprocedure('berth_d1.settle_schedule(uuid,uuid,text,text,jsonb)'))
)
SELECT session_user = 'berth_d1_scheduler'
  AND current_setting('role') IN ('none', 'berth_d1_scheduler')
  AND EXISTS (
    SELECT FROM pg_roles r
    WHERE r.rolname = session_user AND r.rolcanlogin
      AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT has_database_privilege(r.oid, current_database(), 'CREATE')
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
      AND NOT EXISTS (SELECT FROM pg_database WHERE datdba = r.oid)
      AND NOT EXISTS (
        SELECT FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_temp%' AND (
          n.nspowner = r.oid OR has_schema_privilege(r.oid, n.oid, 'CREATE')
          OR (left(n.nspname, 6) = 'berth_' AND has_schema_privilege(r.oid, n.oid, 'USAGE WITH GRANT OPTION'))
        )
      )
      AND NOT EXISTS (
        SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE left(n.nspname, 6) = 'berth_' AND (
          c.relowner = r.oid
          OR (c.relkind IN ('r', 'p', 'v', 'm', 'f') AND (
            has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
            OR has_any_column_privilege(r.oid, c.oid, 'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
            OR EXISTS (
              SELECT FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                AND has_column_privilege(r.oid, c.oid, a.attnum, 'SELECT')
                AND NOT (n.nspname = 'berth_d1' AND (
                  (c.relname = 'schedule_operation' AND a.attname IN ('id', 'owner_removal_recorded'))
                  OR (c.relname = 'schedule_receipt' AND a.attname = 'operation_id')
                ))
            )
          ))
          OR (c.relkind = 'S' AND has_sequence_privilege(r.oid, c.oid, 'USAGE,SELECT,UPDATE'))
        )
      )
      AND NOT EXISTS (
        SELECT FROM scheduler_routines s
        WHERE s.oid IS NULL OR NOT has_function_privilege(r.oid, s.oid, 'EXECUTE')
      )
      AND NOT EXISTS (
        SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE left(n.nspname, 6) = 'berth_' AND (
          p.proowner = r.oid OR has_function_privilege(r.oid, p.oid, 'EXECUTE WITH GRANT OPTION')
          OR (has_function_privilege(r.oid, p.oid, 'EXECUTE')
            AND NOT EXISTS (SELECT FROM scheduler_routines s WHERE s.oid = p.oid))
        )
      )
  );
$function$;
REVOKE ALL ON FUNCTION berth_d1.scheduler_restricted() FROM PUBLIC;

-- Use the fresh row version after lock contention. Every caller samples its
-- deadline after this lock, including when independent owner intake won it.
CREATE FUNCTION berth_d1.lock_schedule_operation(approval_id uuid) RETURNS berth_d1.operation
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  approval berth_d1.operation;
BEGIN
  IF berth_d1.scheduler_restricted() THEN
    SELECT o.* INTO approval FROM berth_d1.operation o
    WHERE o.id = approval_id FOR UPDATE;
  END IF;
  IF approval.outcome <> 'active' OR approval.owner_evidence IS NOT NULL THEN RETURN NULL; END IF;
  RETURN approval;
END;
$function$;
REVOKE ALL ON FUNCTION berth_d1.lock_schedule_operation(uuid) FROM PUBLIC;

CREATE FUNCTION berth_d1.begin_schedule(approval_id uuid, receipt_hash text, occurrence_at timestamptz,
  expected_cutoff timestamptz DEFAULT NULL, expected_prior_occurrence timestamptz DEFAULT NULL)
RETURNS TABLE (account_id text, name text, provisioning_id uuid, dispatch_id uuid,
  emptiness jsonb, acknowledged_at timestamptz, remaining_ms integer, provisioning_ownership jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  approval berth_d1.operation := berth_d1.lock_schedule_operation(approval_id);
  checked_at timestamptz := clock_timestamp();
  owned jsonb;
  epoch uuid;
BEGIN
  IF approval.id IS NULL OR checked_at < approval.opens_at OR checked_at > approval.closes_at - interval '1 millisecond'
    OR (expected_cutoff IS NOT NULL AND approval.closes_at IS DISTINCT FROM expected_cutoff)
    OR receipt_hash IS NULL OR receipt_hash !~ '^[0-9a-f]{64}$' OR occurrence_at IS NULL
    OR occurrence_at < greatest(approval.opens_at, approval.authorized_at)
    OR occurrence_at > checked_at OR occurrence_at < checked_at - interval '5 minutes'
    OR (approval.dispatch_id IS NOT NULL AND (
      approval.provisioning_id IS NULL OR approval.acknowledged_at IS NULL
      OR approval.request_count <> 2 OR approval.request_count >= approval.request_limit
    ))
  THEN RETURN; END IF;

  IF approval.provisioning_id IS NOT NULL THEN
    SELECT p.ownership INTO owned FROM berth_d1.operation p WHERE p.id = approval.provisioning_id;
    IF approval.emptiness IS NULL OR owned IS NULL THEN RETURN; END IF;
  END IF;

  -- Only qualification B requires one prior receipt of the exact approved A tick.
  IF expected_prior_occurrence IS NOT NULL AND NOT EXISTS (
    SELECT FROM berth_d1.schedule_receipt r WHERE r.operation_id = approval_id
    GROUP BY r.operation_id HAVING count(*) = 1 AND min(r.scheduled_at) = expected_prior_occurrence
  ) THEN RETURN; END IF;

  INSERT INTO berth_d1.schedule_receipt (delivery_hash, operation_id, scheduled_at)
  VALUES (receipt_hash, approval_id, occurrence_at) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE berth_d1.operation o SET dispatch_id = coalesce(approval.dispatch_id, gen_random_uuid())
  WHERE o.id = approval_id RETURNING o.dispatch_id INTO epoch;
  -- The caller subtracts the full query round trip, including lock wait.
  RETURN QUERY SELECT approval.account_id, approval.name, approval.provisioning_id, epoch,
    approval.emptiness, approval.acknowledged_at,
    floor(extract(epoch FROM (approval.closes_at - statement_timestamp())) * 1000)::integer, owned;
END;
$function$;
REVOKE ALL ON FUNCTION berth_d1.begin_schedule(uuid, text, timestamptz, timestamptz, timestamptz) FROM PUBLIC;

-- The remaining commands advance only the active, in-window execution epoch
-- of a claimed native occurrence. Fixture reconciliation stays with its own
-- connection and can use its separately bounded post-expiry lookup.
CREATE FUNCTION berth_d1.lock_schedule_epoch(approval_id uuid, epoch uuid) RETURNS berth_d1.operation
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  approval berth_d1.operation := berth_d1.lock_schedule_operation(approval_id);
BEGIN
  IF approval.id IS NULL OR epoch IS NULL OR approval.dispatch_id IS DISTINCT FROM epoch
    OR NOT EXISTS (SELECT FROM berth_d1.schedule_receipt WHERE operation_id = approval_id)
  THEN RETURN NULL; END IF;
  RETURN approval;
END;
$function$;
REVOKE ALL ON FUNCTION berth_d1.lock_schedule_epoch(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION berth_d1.reserve_schedule_request(approval_id uuid, epoch uuid, request_kind text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  approval berth_d1.operation := berth_d1.lock_schedule_epoch(approval_id, epoch);
  checked_at timestamptz := clock_timestamp();
  expected_kind text;
BEGIN
  IF approval.id IS NULL OR checked_at < approval.opens_at OR checked_at >= approval.closes_at
    OR approval.request_count >= approval.request_limit
  THEN RETURN false; END IF;

  expected_kind := CASE WHEN approval.provisioning_id IS NULL THEN
    CASE approval.request_count WHEN 0 THEN 'inventory' WHEN 1 THEN 'create' END
  ELSE
    CASE approval.request_count WHEN 0 THEN 'get' WHEN 1 THEN 'delete'
      WHEN 2 THEN CASE WHEN approval.acknowledged_at IS NOT NULL THEN 'inventory' END END
  END;
  IF expected_kind IS NULL OR request_kind IS DISTINCT FROM expected_kind THEN RETURN false; END IF;

  UPDATE berth_d1.operation SET request_count = approval.request_count + 1 WHERE id = approval_id;
  INSERT INTO berth_d1.request (operation_id, ordinal, kind, reserved_at)
  VALUES (approval_id, approval.request_count + 1, expected_kind, checked_at);
  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION berth_d1.reserve_schedule_request(uuid, uuid, text) FROM PUBLIC;

CREATE FUNCTION berth_d1.acknowledge_schedule_delete(approval_id uuid, epoch uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  approval berth_d1.operation := berth_d1.lock_schedule_epoch(approval_id, epoch);
  checked_at timestamptz := clock_timestamp();
BEGIN
  IF approval.id IS NULL OR checked_at < approval.opens_at OR checked_at >= approval.closes_at OR approval.provisioning_id IS NULL
    OR approval.acknowledged_at IS NOT NULL OR approval.request_count <> 2
    OR NOT EXISTS (SELECT FROM berth_d1.request WHERE operation_id = approval_id AND ordinal = 2 AND kind = 'delete')
  THEN RETURN false; END IF;

  UPDATE berth_d1.operation SET acknowledged_at = checked_at WHERE id = approval_id;
  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION berth_d1.acknowledge_schedule_delete(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION berth_d1.settle_schedule(approval_id uuid, epoch uuid, final_outcome text,
  final_reason text, owned jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  approval berth_d1.operation := berth_d1.lock_schedule_epoch(approval_id, epoch);
  checked_at timestamptz := clock_timestamp();
BEGIN
  IF approval.id IS NULL OR checked_at < approval.opens_at OR checked_at >= approval.closes_at
    OR final_outcome IS NULL OR final_outcome NOT IN ('succeeded', 'failed', 'needs-reconciliation')
    OR final_reason IS NULL OR octet_length(final_reason) NOT BETWEEN 1 AND 128
    OR approval.ownership IS NOT NULL
  THEN RETURN false; END IF;

  IF final_outcome = 'succeeded' AND approval.provisioning_id IS NULL THEN
    IF jsonb_typeof(owned) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
    IF approval.request_count <> 2
      OR NOT EXISTS (SELECT FROM berth_d1.request WHERE operation_id = approval_id AND ordinal = 2 AND kind = 'create')
      OR owned - ARRAY['source', 'accountId', 'name', 'uuid'] <> '{}'::jsonb
      OR owned->>'source' IS DISTINCT FROM 'create-response'
      OR owned->'accountId' IS DISTINCT FROM to_jsonb(approval.account_id)
      OR owned->'name' IS DISTINCT FROM to_jsonb(approval.name)
      OR jsonb_typeof(owned->'uuid') IS DISTINCT FROM 'string'
      OR NOT coalesce(owned->>'uuid' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$', false)
    THEN RETURN false; END IF;
  ELSIF owned IS NOT NULL THEN RETURN false;
  ELSIF approval.provisioning_id IS NOT NULL AND (
    final_outcome = 'failed' OR (final_outcome = 'succeeded' AND (
      approval.request_count <> 3 OR approval.acknowledged_at IS NULL
      OR NOT EXISTS (
        SELECT FROM berth_d1.request WHERE operation_id = approval_id AND ordinal = 3 AND kind = 'inventory'
          AND reserved_at >= approval.acknowledged_at
      )
    ))
  ) THEN RETURN false;
  END IF;

  UPDATE berth_d1.operation SET outcome = final_outcome, reason = final_reason,
    ownership = owned, settled_at = checked_at WHERE id = approval_id;
  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION berth_d1.settle_schedule(uuid, uuid, text, text, jsonb) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION berth_d1.begin_schedule(uuid, text, timestamptz, timestamptz, timestamptz),
  berth_d1.reserve_schedule_request(uuid, uuid, text), berth_d1.acknowledge_schedule_delete(uuid, uuid),
  berth_d1.settle_schedule(uuid, uuid, text, text, jsonb) TO berth_d1_scheduler;

-- Fixture and scheduler writes both preserve recorded ownership and first acknowledgment.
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
