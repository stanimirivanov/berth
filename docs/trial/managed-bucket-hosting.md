# Managed bucket hosting candidate

[#241](https://github.com/stanimirivanov/berth/issues/241) packages the managed
application for local qualification. The historical Partial / no-go trial
verdict remains in effect. [#210](https://github.com/stanimirivanov/berth/issues/210)
requires a separate release decision and live qualification.

## Local entry points

| Command | Output or boundary |
| --- | --- |
| `pnpm build:managed-bucket` | `dist/managed-bucket.zip` and its SHA-256. The Neon Function is `berthbucket241`, defined by `managedBucketFunction` in `neon.ts`. |
| `pnpm build:ui:managed` | `ui/dist/managed/ui` contains the Pages `browser/` and `functions/` directories. The enclosing staged tree carries their fixed source dependencies. |
| `pnpm test:managed-bucket-db` | Real handlers with restricted logins on disposable PostgreSQL. The fixture checks OCI signatures and intercepts the transport before its network boundary. |
| `pnpm test:bucket-provisioning-browser` | Local workflow checks, including the managed Pages boundary and schedule delivery with the owner browser closed. |
| `pnpm build:ui:read-only` | Separate rollback artifact at `ui/dist/read-only`. See the [read-only release and rollback procedure](read-only-release.md). |

Set `BERTH_TEST_POSTGRES_PORT` to the disposable loopback service for both
lifecycle test commands. CI runs the dedicated database checks before the
allowance integration suite, which retains its fixture schema for the rest of
the job. Record the exact candidate commit and zip hash, the staged Pages
artifact digest and the Wrangler version when recording a qualification.

From `ui/dist/managed/ui`, compile the staged Pages Functions with the same
Wrangler pin as the [read-only qualification](read-only-release.md#prepare-the-candidate).

```sh
scratch=$(mktemp -d)
pnpm dlx wrangler@4.168.0 pages functions build functions \
  --outdir "$scratch/worker" --output-routes-path "$scratch/routes.json" \
  --compatibility-date 2024-11-11
```

The managed artifact serves static assets with the generated CSP and exposes
only the approved same-origin API routes. The scheduled path is a native Neon
invocation and has no Pages route.

## Private bindings and roles

Use versions 014 through 031 of the migrations relevant to this application, in
order. The separate OCI allowance collector and owner evidence writer retain
their existing access. Migration `023_managed_bucket_access.sql` creates the
managed roles with `NOLOGIN NOINHERIT`. A later authorized setup would enable the
individual logins and arrange private passwords. Use direct `neondb` connections
on the same Neon endpoint with `sslmode=verify-full&channel_binding=require`.
The runtime checks the effective role, membership, ownership and exact managed
relation grants on connection. Keep grant options off the managed schema,
relation, column and snapshot privileges. If Neon supplies `DATABASE_URL` or `DATABASE_URL_UNPOOLED`, either
must match the validated writer binding.

For a managed upgrade, disable the trigger before applying migration
`024_bucket_name_refresh.sql` and the managed access grants in
`025_managed_bucket_name_refresh_access.sql` and
`026_managed_name_refresh_eligibility.sql`. Switch the managed Function and
independent owner intake command to the matching candidate before re-enabling
managed access. The old versions reject the expanded grant set. If rollback
requires the older managed versions, revoke the refresh table grants introduced
by migrations 025 and 026 as applicable to the version being restored. Preserve
the refresh evidence and shared delivery receipts. For a rollback to the #262
candidate, revoke only the two column grants from migration 026. The separately
staged read-only release uses its own logins.

Apply migration `029_bucket_execution_start.sql` before using the managed
Function and Pages artifact that support scheduled bucket starts. Keep the
trigger disabled for the upgrade. A scheduled plan retains its exact start and
deadline. Before restoring a runtime that predates migration 029, let all
approved scheduled operations settle, cancel them in History while cancellation
remains available, or wait for their windows to expire. Revoke the writer's
`INSERT (execution_starts_at)` grant for that rollback and keep the new column
and retained evidence.

| Neon binding | Capability |
| --- | --- |
| `BERTH_MANAGED_READ_DATABASE_URL` | `berth_bucket_reader` projects read-only History, Inventory and owner refresh status. |
| `BERTH_MANAGED_WRITE_DATABASE_URL` | `berth_bucket_writer` records reviews, approvals, cancellations, observations, refreshes, claims and request reservations. |
| `BERTH_MANAGED_SETTLEMENT_DATABASE_URL` | `berth_bucket_settlement` finalizes hosted teardown and its receipts. |
| `BERTH_MANAGED_ALLOWANCE_DATABASE_URL` | `berth_bucket_allowance_reader` executes the retained snapshot reader. |
| `BERTH_MANAGED_READ_TOKEN`, `BERTH_MANAGED_ACTION_TOKEN` | Distinct service tokens for read and action requests. |
| `BERTH_MANAGED_RETRY_OWNER_CREDENTIAL` | Existing owner Retry credential that opens a short-lived reconciliation session. |
| `BERTH_MANAGED_TRIGGER_ID` | Exact native Neon schedule trigger ID. `managedBucketSchedule` defines the `berth-managed-bucket` trigger as disabled. |
| `BERTH_OCI_TENANCY`, `BERTH_OCI_NAMESPACE`, `BERTH_OCI_REGION`, `BERTH_OCI_COMPARTMENT` | Exact tenancy, namespace, home region and managed compartment. |
| `BERTH_OCI_USER`, `BERTH_OCI_KEY`, `BERTH_OCI_FINGERPRINT` | Scoped service signer with matching RSA key and fingerprint. |
| `BERTH_OCI_FREE_PLAN_EVIDENCE` | Dated account evidence with `tenancy`, `region`, `plan` (`always-free-only`) and `observedAt`. |

Owner refreshes start when the managed Pages route receives
`POST /api/inventory/bucket-name-refresh` with `requestId` and `mode` (either
`standard` or `diagnostic`). Reuse the same request ID when retrying the same
owner intent. The response gives the durable attempt ID or the specific
admission reason. `GET` on the same path returns the latest saved status, or the
saved attempt matching `?id=...`. It exposes coverage counts, timestamps and
a bounded gap code and whether a new diagnostic is currently eligible. The
status read makes no provider request. Admission rechecks eligibility under the
tenancy lock. Allowance and name evidence stay in the application
ledgers. Current name qualification begins Unknown and uses the latest fresh,
complete refresh. Saved plans retain their original per-name evidence.

Each attested delivery gives eligible teardown and read reconciliation priority,
then advances a pending refresh by at most one signed request. Discovery
starts at the tenancy root and accepts one terminal hierarchy page. The root
and all active compartments require one terminal bucket listing each in the
configured home-region namespace, with eight total dispatches at most.
A denied, paginated, invalid or timed-out reply leaves coverage incomplete.

Managed review, approval, and scheduled eligibility read external request
evidence from PostgreSQL. The runtime adds native managed requests and unused
reserves and applies the qualified OCI monthly meter cutoff. Use the
[request activity cutover procedure](managed-request-activity.md) to register
sources, publish evidence, attest shutdown, and hold admission for independent
cleanup. See the [allowance evidence contract](../oci-storage-allowance.md) for
meter qualification.

Bind `BERTH_HISTORY_SITE_ORIGIN` to the canonical Pages origin and
`BERTH_BUCKET_NEON_ORIGIN` to the managed Function's HTTPS origin. Match
`BERTH_BUCKET_READ_UPSTREAM_TOKEN` and `BERTH_BUCKET_ACTION_UPSTREAM_TOKEN` to the
distinct Neon service tokens. Use a separate `BERTH_BUCKET_ACCESS_TOKEN` for the
owner's existing sign-in flow. The allowance panel and allowance evidence intake
use their dedicated Function and existing private upstream bindings. Keep all
service tokens, connection URLs, key material and raw evidence server-side.

## Setup target activation

[Held OCI Setup verification](held-oci-setup-verification.md) defines the
restricted window, receipt and proof contract installed by migration 031.

Migration `028_setup_target_activation.sql` installs the Setup revision pointer
in the existing managed ledger. The owner Setup Pages deployment keeps verified
provider targets and their encrypted credentials in D1. The managed ledger
stores provider-specific opaque revision IDs and compares the expected active
revision under the same tenancy lock as managed approvals and reservations. It
also proves the stable identity of that ledger and its managed tenancy before
accepting a revision.
Queued or active work and unresolved writes block a replacement. Retained
sources require a complete owner-attested inventory with no admission hold.
Reconcile possible sends and release retained reserves before activating the
replacement. [Request activity procedure](managed-request-activity.md#publish-and-reconcile-observations)

An exact replay of a committed revision returns the original success without
issuing provider calls.

The managed host's `BERTH_SETUP_TARGET_DATABASE_URL` uses the restricted
`berth_setup_target` login on the same direct PostgreSQL endpoint as the writer,
with the same verified TLS and SCRAM channel binding. Migration 028 starts the
role with `NOLOGIN`. Migration 030 adds runtime confirmation. Migration 032
requires exact held proof to activate OCI and retains independent publication
pointers for the runtime target and Setup key custody.

Configure `BERTH_SETUP_VERIFICATION_DATABASE_URL` using the restricted
`berth_setup_verification` login on that same direct, pinned database host.
Migration 031 starts it with `NOLOGIN NOINHERIT`. Enable each login separately
with its own credential. The bridge verifies the exact grants at connection
time and accepts only its fixed verification commands. The activation login
publishes exact staged OCI proof and the verification login records reads.
Bind a dedicated `BERTH_SETUP_TARGET_TOKEN` to the managed host and the matching
owner Setup deployment, independent of the existing managed read and action
tokens. Configure the managed endpoint in the
[owner Setup runbook](owner-setup-release.md#configure-once).

Keep the control connection pinned to the same managed ledger when preparing a
new Neon branch or OCI compartment. Apply migration
`030_setup_operation_readiness.sql`, `031_held_oci_setup_verification.sql` and
`032_oci_setup_activation.sql` before updating the managed binaries. Set
`BERTH_SETUP_OPERATION_READINESS=required` for installations using owner Setup.
Setup confirms the resolved Neon writer and verified saved OCI compartment
against the managed runtime and records the result for 15 minutes. The
readiness check uses the saved OCI selection. Review, approval and dispatch
use retained OCI operation evidence subject to their own freshness and request
accounting gates. A successful replacement holds new provisioning until Setup
confirms a matching runtime for the current revisions. Saved offers from previous
revisions require another review.
A same-target OCI key rotation preserves the confirmed runtime binding and the
managed signer. History, Retry and teardown retain their original bindings. Independent legacy
writers remain subject to the existing cutover procedure.

Retain all migrations, custody and verification records when rolling back
owner Setup. Follow the [held release procedure](owner-setup-release.md) for
a window-aware or provider-free rollback. For an independent rollback to the
older managed runtime without Setup readiness, retain migration 030 and its
records. Before
restoring older managed artifacts, revoke only the writer's
`EXECUTE ON berth_setup_control.runtime_binding(text,text,boolean)` and the
Setup login's `EXECUTE ON berth_setup_control.confirm_runtime(text,text,uuid,uuid,text)`.
The rollback runtime still holds new provisioning after a published change
while preserving retained evidence.

## Independent owner intake

Follow the [independent OCI cleanup procedure](../managed-bucket-teardown.md#independent-owner-cleanup).
The independent command reads three absolute owner-only file paths outside the
checkout. Use a JSON scope file containing `tenancy`, `namespace`, `region` and
`compartment`, a URL file for `berth_bucket_owner_evidence`, and a JSON receipt
with `target`, `teardown`, `providerId`, `observedAt`, `presence`, `deletion`
and `absence`. The deletion carries the condition's `revision`, `status` 204,
`requestId`, `acknowledgedAt` and `kind` `conditional-delete`. The absence
includes the exact `scope`, `status` 200, a separate `requestId` and `kind`
`complete-authenticated-listing`. Set `presence` to `verified-absent` only for a
qualified receipt.

```sh
pnpm managed-bucket:record-owner \
  --scope-file "$scope_file" --database-url-file "$owner_url_file" \
  --receipt-file "$receipt_file"
```

Keep that login off both hosts. The command can record a confirmed removal and
report `recorded`, `already-recorded` or `rejected`. The original hosted outcome,
leases and accounting remain separate. Preserve the private receipt and reconcile
before retrying if acknowledgement is uncertain.

## Release gates and fallback

Keep the trigger disabled until a separately authorized exercise establishes
the actual gateway attestation, confirms the exact database and OCI access,
and verifies fresh eligible account, storage and request evidence. Before
routine hosted use, verify that the configured managed signer can discover
the whole compartment tree from the home-region tenancy root and list the
configured namespace in the root and every active compartment. Qualify those
reads with the durable refresh, including terminal-page and receipt validation.
The disposable signed fixture verifies the wire contract. The signer grants
and current hosting headroom require separate live evidence under #210.
Independently verify owner cleanup access and attest the verified
request source inventory before routine use. Review the gateway's treatment of
the schedule attestation header before allowing real dispatch.
Qualify one provision and a separately approved teardown with the owner computer
offline throughout each hosted operation. Keep the 160 normal and 40 protected
request bounds and the seven-request teardown cap.

The managed artifact projects the managed ledger for History and Inventory.
The existing retained-trial History and Inventory deployments and the separate
read-only rollback artifact remain available. Decide before release whether the
managed UI should also project retained-trial records. Keep the historical
ledgers separate.

If qualification cannot proceed or hosted results become uncertain, keep or
restore the separately staged read-only artifact, keep the managed trigger
disabled and retain the saved operation evidence. Reconcile any possible writes
through Retry or the independently authorized OCI cleanup path.
