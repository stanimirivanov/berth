# Neon D1 replay qualification

Issue #257 builds a separate Node 24 archive, `dist/d1-neon-qualification.zip`,
for two scheduled occurrences against one synthetic, already-acknowledged
teardown in disposable PostgreSQL. The only simulated provider action is one
in-process final inventory read. The archive contains no D1 or OCI transport
and takes no provider API credentials. The separate [local D1 schedule package](d1-schedule-package.md)
remains available. The [previous Neon proof](d1-neon-schedule-evidence.md)
records gateway and native retry evidence for its own artifact. The verdict
remains partial/no-go and OCI #210 remains on hold.

## Offline verification

Use the pinned Node and pnpm from the repository. Start a fresh local-only
PostgreSQL 17 fixture with the [CI image and test database values](../../.github/workflows/ci.yml).
Bind its published port to `127.0.0.1`. For the exact ZIP test, enable TLS with
an ephemeral key and a certificate whose DNS SAN is `ep-fixture.aws.neon.tech`.
For example, use the commands below for a dedicated running fixture. Set
`DISPOSABLE_CONTAINER` to its exact local container ID and
`DISPOSABLE_POSTGRES_PORT` to its published loopback port.

```bash
umask 077
D1_TLS_DIR=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -noenc -sha256 -days 1 \
  -subj '/CN=Berth disposable TLS fixture' \
  -addext 'subjectAltName=DNS:ep-fixture.aws.neon.tech' \
  -keyout "$D1_TLS_DIR/server.key" -out "$D1_TLS_DIR/server.crt"
docker cp "$D1_TLS_DIR/server.crt" "$DISPOSABLE_CONTAINER:/tmp/berth-d1.crt"
docker cp "$D1_TLS_DIR/server.key" "$DISPOSABLE_CONTAINER:/tmp/berth-d1.key"
docker exec -u 0 "$DISPOSABLE_CONTAINER" sh -ec \
  'chown postgres:postgres /tmp/berth-d1.crt /tmp/berth-d1.key && chmod 600 /tmp/berth-d1.key'
docker exec -u postgres "$DISPOSABLE_CONTAINER" psql -d neondb -v ON_ERROR_STOP=1 \
  -c "ALTER SYSTEM SET ssl_cert_file = '/tmp/berth-d1.crt'" \
  -c "ALTER SYSTEM SET ssl_key_file = '/tmp/berth-d1.key'" \
  -c 'ALTER SYSTEM SET ssl = on' \
  -c 'SELECT pg_reload_conf()'
export BERTH_TEST_POSTGRES_PORT="$DISPOSABLE_POSTGRES_PORT"
export BERTH_TEST_POSTGRES_CA_FILE="$D1_TLS_DIR/server.crt"
pnpm run build:d1-neon-qualification
pnpm run test:d1-lifecycle-db
pnpm run test:d1-neon-qualification-db
pnpm check:fast
pnpm check
```

The fixture's network authentication must use SCRAM. CI runs
`test:d1-lifecycle-db` for scheduler grants and exact locked timestamp checks
on PostgreSQL. That suite also loads the emitted qualification handler to check
startup binding fingerprints and exercise a local authentication fixture. It
rejects plain SCRAM and an untrusted certificate and reaches SQL only after a
verified SCRAM-PLUS exchange. Public request tests simulate the Neon gateway by
stripping incoming `X-Neon-*` headers. The builder fixes the ZIP timestamp so a
reproducible build can match the hash reported by the handler tests. Run
`test:d1-neon-qualification-db` locally for the combined exact ZIP and real
PostgreSQL replay proof over TLS. It requires the loopback port and certificate
above and remaps only the fixture hostname's TCP destination, preserving
hostname verification and SCRAM channel binding. It opens fresh scheduler sessions.
Run the two DB suites sequentially because each owns the same disposable schema
and roles. Remove the disposable container and temporary TLS files after use.

The expected local record contains ordered A and B receipt digests on one
operation and one preexisting dispatch UUID. A returns `503` with `Retry-After:
3` after its receipt commits, with the two seeded charges intact. Replaying A
with the same digest, and offering A with a different digest, leave that snapshot
unchanged. B adds the sole simulated `inventory` charge and settles the fixture
as `succeeded` / `verified-removal`. Out-of-order B, an unrelated earlier receipt,
expired delivery and attachment drift leave the snapshot unchanged. PostgreSQL
matches the actual approval cutoff and the sole prior A receipt for B at full
timestamp precision while holding the approval lock. These observations establish
local packaging, PostgreSQL and replay behavior. Native gateway attestation,
Neon injection, automatic retry timing, plan allowance and hosted cleanup
require separately authorized evidence.

## Future owner approval and staging

Require separate written authorization for the ZIP SHA-256, named Neon project
and isolated disposable branch, direct `neondb` endpoint, scheduler login,
synthetic operation and dispatch UUIDs, enablement time and cutoff, and exact
cleanup scope. Use a fresh target without application data, inherited schedules,
usable provider service bindings or other workloads. Check the branch and endpoint
association, the available roles, any inherited resources, and whether the
owner can remove the exact target independently of the Function or SQL. Capture
baseline inventory for the project and any resources that must survive. If a
suitable disposable target cannot be provisioned within scope, stop. The existing
read-only deployments and their branch are outside this runbook's write scope.

Record the project name and dated Free-plan status, region, account billing
basis, available branch/compute/storage/transfer headroom, and isolation from
other usage. Separately record Functions usage and remaining allowance as
unknown if the supported Free surfaces do not expose them. Record the observed
evidence source and time and an explicit owner decision accepting that limited
uncertainty for this bounded qualification. Budget the two public probes, two
planned occurrences, A's requested retry, and queued or platform retries. Reserve owner time and access for
cleanup independent of Functions availability. Known insufficient allowances,
unconfirmed Free billing, isolation or cleanup authority, or an owner upgrade
prompt stop staging. Do not infer zero usage or exact remaining headroom.
[Free Functions evidence policy](functions-headroom.md#future-evidence-and-verdict-rules)

Before enabling anything, confirm a primary operator and an independent owner
with verified control-plane access and the exact cleanup target, both available
through 15 minutes after enablement. Record the independent owner's fallback
access and contact path. The trigger must be disabled and read back by five
minutes after enablement. Schedule UTC minute A after the planned enablement
with time to read back the schedule, and B exactly one minute after A in the
same UTC hour. Bind an
absolute cutoff after B and no later than five minutes after the planned
enablement. Use canonical `YYYY-MM-DDTHH:mm:ss.sssZ` for all three and `.000Z` at
minute boundaries for A and B. If actual enablement diverges from the approved
window, stop and clean up. Record actual enablement acknowledgement time for
the shutdown deadline.

1. Verify the approved branch and endpoint in the Neon control plane before
   opening a private owner `psql` session. Install [D1 lifecycle SQL](../../sql/d1-lifecycle.sql)
   followed by [D1 scheduler SQL](../../sql/d1-scheduler.sql) on that target.
   Verify the three newly installed roles have `NOLOGIN` and no credentials. Keep
   executor and owner-evidence roles `NOLOGIN`. In private `psql` use
   `SET password_encryption = 'scram-sha-256'`, then `\password berth_d1_scheduler`
   with a new random password and `ALTER ROLE berth_d1_scheduler LOGIN`. Use an
   owner-only password store or protected libpq passfile. Keep the password and
   full URL outside source, shell arguments/history, evidence and logs. Verify
   privilege denials as described below. An unexpected grant, membership or
   failed denial stops staging. [PostgreSQL psql password handling](https://www.postgresql.org/docs/17/app-psql.html)
2. Deploy the reviewed ZIP to `berthd1qualify257` on that branch with runtime
   `nodejs24` and only the two inert database overrides. Use a private deployment
   client to send multipart `zip`, `runtime` and JSON `environment` fields. Load
   any control-plane credential from an owner-controlled private store into the
   client. Keep deployment bodies private and redact environment values. The ZIP
   is inert while its qualification bindings are missing. Confirm the deployment
   is active before creating a trigger. [Neon Function deploy API](https://neon.com/docs/compute/functions/deploy#deploy-with-the-api)
3. Create `berth-d1-neon-qualification` with type `schedule`, exact Function slug
   `berthd1qualify257`, path `/scheduled` and `enabled: false`. Replace the
   descriptor's template cron with the approved two-tick expression
   `<minute-A>,<minute-B> <hour> <day-of-month> <month> *` in UTC. Read back the project/branch, version, returned `trigger-<uuid>`, type, slug,
   path, cron, `inherited: false`, `enabled: false` and `next_run_at: null`. Use
   this ID, which is generated by Neon. [Neon schedule configuration](https://neon.com/docs/compute/functions/triggers/schedule)
4. Install the exact synthetic seed below. Redeploy the **same ZIP** on the
   same slug with the full bindings while the trigger remains disabled. Verify
   the exact private submitted values, branch destination and archive hash. Check
   the returned deployment ID and its active status, then allow the documented
   overlap of roughly one minute during which the previous deployment can still
   serve traffic. After the overlap, require the public denial probes and the
   matching live startup fingerprint described below. Record the private
   credential check and both inert overrides. Reconfirm the disabled trigger
   readback from step 3. If any value, destination or active state is uncertain, stop. [Neon branch-scoped variables and overrides](https://neon.com/docs/compute/functions/environment-variables),
   [Neon deployment states](https://neon.com/docs/compute/functions/deploy#deployment-states)

| Binding | Owner-supplied value |
| --- | --- |
| `NEON_BRANCH_ID` | Neon-injected ID of the actual branch. Omit from the deployment payload. |
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED` | Each exactly `berth-d1-disabled`, including the inert deployment. |
| `BERTH_D1_QUALIFICATION_BRANCH_ID` | Approved exact branch ID. |
| `BERTH_D1_QUALIFICATION_ENDPOINT` | Approved direct `ep-…neon.tech` hostname. |
| `BERTH_D1_QUALIFICATION_DATABASE_URL` | Private `postgresql://berth_d1_scheduler:<encoded-password>@<approved-direct-host>/neondb?sslmode=verify-full&channel_binding=require` URL. The role, database, TLS and SCRAM binding are required. |
| `BERTH_D1_QUALIFICATION_OPERATION_ID` | Exact owner-approved synthetic teardown UUID from the seed. |
| `BERTH_D1_QUALIFICATION_DISPATCH_ID` | Exact preexisting synthetic dispatch UUID from the seed. |
| `BERTH_D1_QUALIFICATION_TRIGGER_ID` | Exact disabled trigger ID returned by Neon. |
| `BERTH_D1_QUALIFICATION_FIRST_AT` | Approved UTC tick A. |
| `BERTH_D1_QUALIFICATION_SECOND_AT` | Approved UTC tick B. |
| `BERTH_D1_QUALIFICATION_CUTOFF` | Approved exclusive Function and SQL cutoff. |

### Active binding readback

Compute the expected SHA-256 from the private JSON object actually submitted
as the full deployment's `environment` field. Set `PRIVATE_DEPLOYMENT_ENV_JSON`
to its protected local file path. The command hashes the UTF-8 bytes of one
ordered JSON array and prints only its digest.

```bash
node --input-type=module - "$PRIVATE_DEPLOYMENT_ENV_JSON" <<'NODE'
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const names = [
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
  "BERTH_D1_QUALIFICATION_BRANCH_ID",
  "BERTH_D1_QUALIFICATION_ENDPOINT",
  "BERTH_D1_QUALIFICATION_OPERATION_ID",
  "BERTH_D1_QUALIFICATION_DISPATCH_ID",
  "BERTH_D1_QUALIFICATION_TRIGGER_ID",
  "BERTH_D1_QUALIFICATION_FIRST_AT",
  "BERTH_D1_QUALIFICATION_SECOND_AT",
  "BERTH_D1_QUALIFICATION_CUTOFF",
];

try {
  const submitted = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const values = names.map((name) => submitted[name]);
  if (
    values.some((value) => typeof value !== "string" || value.length === 0) ||
    values[0] !== "berth-d1-disabled" ||
    values[1] !== "berth-d1-disabled"
  ) throw Error();
  console.log(createHash("sha256").update(JSON.stringify(values)).digest("hex"));
} catch {
  console.error("Could not read the approved nonsecret deployment bindings.");
  process.exitCode = 1;
}
NODE
```

The two generic URL variables must contain the inert literal. The private
database URL and password are excluded from the fingerprint. The startup
diagnostic is emitted only after the injected branch matches the expected
branch and the complete environment passes validation. A private restricted
session separately verifies the scheduler credentials and denials.

After propagation and both public `401` probes, verify the live Function logs
for the exact branch, slug and active deployment ID. Require a startup entry
from that deployment with `d1Qualification: "binding-validated"` and
`bindingSha256` equal to the expected digest. Record the active ID and matching
digest and stop on missing, stale or mismatched evidence. The `401` responses
establish public denial. The scoped startup log establishes the exact nonsecret
values independently. Complete both checks while the trigger is disabled.

### Restricted-session probes

Use libpq with `sslmode=verify-full` and `channel_binding=require` on the same
direct endpoint and same scheduler login. Use a private passfile or prompt for
the password. With the trigger disabled, capture the results (and `SQLSTATE` on
denials) through the restricted login before installing the seed. Use
`\set VERBOSITY verbose` and run each denial independently in a transaction
followed by `ROLLBACK`. Expect `42501` for every denial.

```sql
SELECT current_user, session_user, current_database(), ssl
FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid();
SELECT id, owner_removal_recorded FROM berth_d1.schedule_operation;
SELECT operation_id FROM berth_d1.schedule_receipt;
SELECT count(*) FROM berth_d1.begin_schedule(
  '00000000-0000-4000-8000-000000000001', repeat('0',64), clock_timestamp());

-- Run each of the following inside its own BEGIN / ROLLBACK.
SELECT * FROM berth_d1.operation;
SELECT * FROM berth_d1.request;
SELECT delivery_hash FROM berth_d1.schedule_receipt;
SELECT scheduled_at FROM berth_d1.schedule_receipt;
UPDATE berth_d1.operation SET request_limit = request_limit WHERE false;
DELETE FROM berth_d1.schedule_receipt WHERE false;
SELECT berth_d1.record_owner_removal('{}'::jsonb);
SET ROLE berth_d1_executor;
SET ROLE berth_d1_owner_evidence;
CREATE TABLE public.berth_d1_privilege_probe (id integer);
```

The positive session identifies `berth_d1_scheduler` as both users, `neondb`
as the database and `ssl = true`. The empty projections and nonexistent
approval return no rows and zero claims. Compare owner role/catalog evidence
against the reviewed grants, including role attributes, memberships and
ownership. Retain the successful and denied results without a credential.

### Exact synthetic seed

With the schedule still disabled, use an owner session on the verified
isolated endpoint to run the [seed script](../../sql/d1-neon-qualification-fixture.sql)
with `psql -f` and the nonsecret psql variables `operation_id`, `dispatch_id`,
`first_at`, `second_at` and `cutoff`. For example, from the repository root in an
already authenticated private owner `psql` session:

```text
\set operation_id '<approved teardown UUID>'
\set dispatch_id '<approved preexisting synthetic dispatch UUID>'
\set first_at '<approved UTC tick A>'
\set second_at '<approved UTC tick B>'
\set cutoff '<approved UTC cutoff>'
\i sql/d1-neon-qualification-fixture.sql
```

The script requires empty lifecycle tables and a future A. It records only
synthetic evidence, including ownership of the fixed fake identity, the
retained preexisting synthetic GET and DELETE charges, and its acknowledgment.
There is no underlying D1 database. The approved teardown closes at the same
absolute cutoff as the Function. Confirm the committed seed has an active
teardown, the approved dispatch UUID, two charges and no native receipts.

### Authorized proof and shutdown

While the trigger is disabled and the bound artifact active, send an unsigned
public POST and a separate public POST carrying a forged `X-Neon-Trigger-Invocation-Id`
and matching v1 envelope for the exact target. Record that the real gateway did
not admit them and confirm the ledger is unchanged. For the armed build the
expected result is `401` on both. Require the active binding readback above
before proceeding. Use the real native trigger for A and B after explicit
owner enablement. Confirm `next_run_at` against the plan. Disconnect the
test browser before enablement if retaining a browser-independent proof.
[Neon trigger attestation and retry semantics](https://neon.com/docs/compute/functions/triggers/overview)

Use owner-side readback during the window and again before removal. Capture
UTC evidence and correlate with Function diagnostics and Neon invocation status.
Use `\set operation_id` with the approved synthetic teardown in private `psql`.

```sql
SELECT delivery_hash, operation_id, scheduled_at
FROM berth_d1.schedule_receipt
WHERE operation_id = :'operation_id'::uuid ORDER BY scheduled_at;
SELECT id, provisioning_id, dispatch_id, opens_at, closes_at, request_count,
       acknowledged_at, outcome, reason, settled_at
FROM berth_d1.operation WHERE id = :'operation_id'::uuid;
SELECT ordinal, kind, reserved_at
FROM berth_d1.request WHERE operation_id = :'operation_id'::uuid ORDER BY ordinal;
```

- A must emit `first-receipt-committed`, matching the durable digest and UTC
  tick, then `503` and `Retry-After: 3`. The retained dispatch and two seeded
  charges must be unchanged. The actual native retry must be eligible, with the
  same digest and tick, and emit `first-no-claim` with a successful no-work
  response. Readback must show no second A receipt, dispatch or inventory
  charge. `first-no-claim` alone is inconclusive.
- B must emit `synthetic-inventory` once with a different receipt digest and the
  exact second tick. Confirm the one new inventory charge, same dispatch,
  terminal `succeeded` / `verified-removal`, and no additional action. Preserve
  case evidence separately from any real provider claim. A missing, late or
  ambiguous occurrence or delivery sequence leaves the hosted proof unresolved.
- Disable immediately after B is evidenced, on an unexpected change, or by
  **five minutes after actual enablement**, whichever is first. Read back the
  exact trigger ID with `enabled: false` and `next_run_at: null`. Record the
  actual disable time and readback. Neon can still deliver queued runs. The
  independent time gate and PostgreSQL cutoff prevent new work after expiry.
- Retain redacted evidence before deleting the disposable target where possible.
  As owner on that target run `ALTER ROLE berth_d1_scheduler NOLOGIN PASSWORD NULL`
  and verify it is disabled. `NOLOGIN` blocks new sessions. Use `pg_stat_activity`
  to identify only that role's remaining `neondb` sessions on the disposable
  branch. Terminate those exact sessions as owner and confirm none remain. Remove
  the exact trigger, Function and its deployment environment, then remove the
  approved isolated branch or project. Confirm their absence and compare surviving
  project inventory with the baseline. Remove private staging material and retain
  only the redacted proof.
- If disablement or SQL is unavailable, the independent owner uses the control
  plane to remove the exact authorized disposable target and verify its absence.
  Stay available through **minute 15 after enablement**. Escalate immediately
  for an unconfirmed step. At handoff retain the exact resource IDs, last verified
  state and UTC timestamps, possible queued invocations or remaining credentials,
  outstanding removal and verification actions, and the accountable owner.
  Mark cleanup unresolved until readback establishes removal.
