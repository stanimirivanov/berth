-- Owner-only synthetic seed for the isolated replay qualification. No provider work.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL TIME ZONE 'UTC';
LOCK TABLE berth_d1.operation, berth_d1.request, berth_d1.schedule_receipt IN ACCESS EXCLUSIVE MODE;
SELECT
  set_config('berth_qualification.operation_id', :'operation_id', true) AS operation_id,
  set_config('berth_qualification.dispatch_id', :'dispatch_id', true) AS dispatch_id,
  set_config('berth_qualification.first_at', :'first_at', true) AS first_at,
  set_config('berth_qualification.second_at', :'second_at', true) AS second_at,
  set_config('berth_qualification.cutoff', :'cutoff', true) AS cutoff
\gset seed_

DO $fixture$
DECLARE
  opened constant timestamptz := date_trunc('milliseconds', clock_timestamp());
  first_at constant timestamptz := current_setting('berth_qualification.first_at')::timestamptz;
  second_at constant timestamptz := current_setting('berth_qualification.second_at')::timestamptz;
  cutoff constant timestamptz := current_setting('berth_qualification.cutoff')::timestamptz;
  teardown constant uuid := current_setting('berth_qualification.operation_id')::uuid;
  epoch constant uuid := current_setting('berth_qualification.dispatch_id')::uuid;
  instance constant uuid := '25700000-0000-4000-8000-000000000001';
  account constant text := '25700000000000000000000000000001';
  fixture_name constant text := 'berth-synthetic-d1-257';
  target constant jsonb := jsonb_build_object('accountId', account, 'name', fixture_name,
    'uuid', '25700000-0000-4000-8000-000000000002');
  provisioning_epoch constant uuid := gen_random_uuid();
  previous_open constant timestamptz := opened - interval '1 minute';
  previous_close constant timestamptz := opened - interval '1 second';
  canonical_time constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.]\d{3}Z$';
BEGIN
  IF current_database() <> 'neondb' OR teardown = instance OR opened >= first_at
    OR first_at IS DISTINCT FROM date_trunc('minute', first_at)
    OR second_at <> first_at + interval '1 minute' OR cutoff <= second_at
    OR cutoff > first_at + interval '5 minutes' OR cutoff > opened + interval '15 minutes'
    OR current_setting('berth_qualification.first_at') !~ canonical_time
    OR current_setting('berth_qualification.second_at') !~ canonical_time
    OR current_setting('berth_qualification.cutoff') !~ canonical_time
    OR EXISTS (SELECT FROM berth_d1.operation)
    OR EXISTS (SELECT FROM berth_d1.request)
    OR EXISTS (SELECT FROM berth_d1.schedule_receipt)
  THEN RAISE EXCEPTION 'D1 qualification seed requires an empty ledger and the approved future UTC window'; END IF;

  INSERT INTO berth_d1.operation (id, account_id, name, opens_at, closes_at, authorized_at,
    request_limit, request_count, dispatch_id, outcome, reason, settled_at, ownership, create_evidence)
  VALUES (instance, account, fixture_name, previous_open, previous_close, previous_open,
    3, 3, provisioning_epoch, 'succeeded', 'synthetic-correlated-create', previous_close,
    target || jsonb_build_object('source', 'synthetic-correlated-create'),
    jsonb_build_object('source', 'synthetic-correlated-create', 'operationId', instance,
      'dispatchId', provisioning_epoch, 'evidenceId', gen_random_uuid(),
      'observedAt', to_char(previous_close, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'target', target));
  INSERT INTO berth_d1.request (operation_id, ordinal, kind, reserved_at) VALUES
    (instance, 1, 'inventory', previous_open), (instance, 2, 'create', previous_open),
    (instance, 3, 'reconcile-get', previous_close);

  INSERT INTO berth_d1.operation (id, provisioning_id, account_id, name, opens_at, closes_at,
    authorized_at, request_limit, request_count, dispatch_id, emptiness, acknowledged_at)
  VALUES (teardown, instance, account, fixture_name, opened, cutoff, opened, 3, 2, epoch,
    jsonb_build_object('source', 'synthetic-fixture', 'target', target, 'empty', true,
      'writeExcluded', true, 'observedAt', to_char(opened, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'writeExcludedUntil', current_setting('berth_qualification.cutoff')), opened);
  INSERT INTO berth_d1.request (operation_id, ordinal, kind, reserved_at) VALUES
    (teardown, 1, 'get', opened), (teardown, 2, 'delete', opened);
END;
$fixture$;
COMMIT;
