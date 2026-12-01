# Managed Object Storage request activity

The managed PostgreSQL ledger projects request activity for the configured OCI
tenancy. The qualified OCI monthly meter supplies billed usage through its cutoff.
Berth adds confirmed current-month charges after that cutoff, any possible send
without a charge time, and the unused portion of each active reserve. Native
`berth_bucket` requests and reserves come from their existing ledger.

## Owner source inventory

Record each source's verified private identity, tenancy scope, original ledger
identity, writer status, and evidence location in the owner's private inventory.
Use a stable opaque alias for each branch or journal when registering it in
PostgreSQL. Raw journals, provider request IDs, private branch IDs, and
credentials stay in owner custody.

| Source | Coverage |
| --- | --- |
| `berth-trial / production` | Verify its private branch ID. Include #14 and #76 trial requests and reserves, current and archived Retry checks, and any continuation child operation. Register restorations, clones, and other branches with distinct activity or remaining dispatch authority. Use the original ledger identities to merge copies. Classify the D1 qualification branch and its expired backup as synthetic. |
| #14 and #15 owner journals | Include preparation, recovery, post-terminal cleanup, and administrator Object Storage reads outside SQL. |
| #76 and #83 owner journals | Include separately journaled checks and cleanup and later same-tenancy diagnostics, preflights, or recovery. Match SQL-backed recovery calls to existing ledger facts. Carry the unresolved #76 PUT until there is evidence that resolves it. |

The historical reports identify what the owner needs to reconcile. [Production
branch record](https://github.com/stanimirivanov/berth/issues/193#issuecomment-7225727668),
[D1 closeout](https://github.com/stanimirivanov/berth/issues/260#issuecomment-7308804572),
[#14 trial accounting](live-results.md), [#15 closeout](owner-closeout.md),
[#83 reconciliation](reconciliation83.md),
[#76 reconciliation record](https://github.com/stanimirivanov/berth/issues/76#issuecomment-7229219718).

## Local installation and cutover

Use a fresh disposable loopback database for rehearsal. Run
`pnpm test:managed-bucket-db` and `pnpm test:bucket-provisioning-db` serially
with `BERTH_TEST_POSTGRES_PORT` set to its port. The managed tests use real
restricted logins, synthetic ledger facts and intercepted OCI traffic. [Live
qualification #210](https://github.com/stanimirivanov/berth/issues/210) owns the
separate live release decision.

1. Keep the managed schedule disabled. Apply the managed migrations through
   `027_managed_request_activity.sql` as authorized database administration.
   The owner controls the projection schema. Enable the separate
   `berth_request_importer` login only for the importer and use the same direct
   endpoint and verified TLS requirements as the managed logins. Its only
   application privilege is the `publish` function. The successful managed
   database login checks expect the new projection grants.
2. As `neondb_owner`, call `berth_request_activity.register(tenancy, alias, kind)`
   for each attested source. Use `local-trial` for the one verified co-located
   trial ledger, `retained` for remote ledgers and journals, and `synthetic`
   for excluded fixtures. The local adapter reads migrations 001 through 012
   directly and checks any saved tenancy binding. Registering a new source
   places an admission hold.
3. Disable legacy hosted triggers, drain queued deliveries, and stop callable
   executor routes and Retry provider checks, including after-expiry checks.
   Verify that approved continuations cannot start a child executor. Finish or
   stop local recovery, diagnostics, preflight, and cleanup work. Retain all
   possible sends as uncertain unless you have specific charge or no-send proof.
4. Publish observations after the hold. Confirm scope, inventory completeness,
   reserves and outstanding calls against private evidence. After the checks,
   call `berth_request_activity.attest(tenancy, checked_at, checks)` as the owner.
   Supply the UTC time when those checks completed. The dated checks object
   contains `hostedTriggersStopped`, `queuedDeliveriesDrained`,
   `executorRoutesStopped`, `retryChecksStopped`, `continuationsStopped`,
   `ownerRunsStopped`, `inventoryComplete`, and `reservesVerified`, each
   explicitly `true`. PostgreSQL requires that the check is within 15 minutes,
   follows the last hold and the latest evidence publications, closures and
   local resolutions, and accompanies complete evidence in the current UTC
   month. Only proceed with the managed candidate and its request-activity
   grants once the applicable release gates are satisfied.

## Publish and reconcile observations

Use parameterized calls from the restricted importer. The arguments to
`berth_request_activity.publish(tenancy, alias, revision, observed_at,
dispatches, reserves)` carry the normalized facts and the UTC observation
watermark from the source. Use the time at which the full source was actually
checked. A new import time alone provides no evidence of coverage. Publish an
updated revision when a source changes and renew observations before the
15-minute coverage limit or on UTC month rollover.

Each request fact has an opaque `id`, canonical UTC `dispatchedAt` (the earliest
possible send time) and `chargedAt` (the confirmed provider charge time, or null).
Include the funding `reserve` ID if applicable. Set `notDispatched` to true only
for proven no-send facts. This preserves a prior debit against any active
reserve without counting a possible charge. A reserve fact contains `id`,
`requests` (full capacity, including used capacity), and `kind` (`cleanup` or
`other`). Unclassified reserves cannot establish that cleanup capacity is free.
Normalize timestamps to UTC with millisecond precision.

For legacy SQL, preserve these identities when importing a copy or matching
journal records. Hash the lowercase UUID text with SHA-256, encoded as
lowercase hex. For a Retry probe, hash the colon-separated operation UUID,
claim UUID, and ordinal, where 1 is the bucket GET and 2 is the list.

| Fact | Opaque identity |
| --- | --- |
| `berth_ledger.requests` normal or cleanup request | `legacy-request-` followed by the request UUID hash. Use `reserved_at` as the earliest possible send time. |
| One probe represented in `berth_retry.reconciliations` or `berth_retry.original_window_checks` | `legacy-retry-` followed by the probe hash. Use `started_at` as the earliest possible send time for both probes. |
| Trial normal or cleanup reserve | `legacy-normal-` or `legacy-cleanup-` followed by the operation UUID hash. Link original-window Retry probes to the normal reserve. After-expiry Retry probes have their own authority and carry no trial reserve ID. |

Use the same identity for copies of an original fact. If a restored branch
independently spends a copied claim or reserve, preserve the distinct dispatch
or reserve with a separate opaque identity and record the fork provenance in
the private inventory. Attest completeness only when the owner can distinguish
copied facts from independent activity.

Object Storage requests use the legacy normal and cleanup meters. Monitoring
requests and Neon invocations have separate meters. A reservation, Retry run
timestamp, or settlement time provides no provider charge time. For a
continuation, use the child operation's own rows and reserve IDs. Keep uncertain
facts even when the trial's SQL dispatch window and its reserves have expired.

Submit a complete snapshot for each retained source. A transaction replaces the
facts and watermark with a strictly increasing revision. An exact replay is
idempotent. Conflicting evidence makes coverage Unknown until a newer valid
revision resolves it. Carry unresolved requests, confirmed current-month
charges, and older debits against reserves that remain active. To change an
existing fact or release an imported reserve, first bind the owner's approval
to the exact replacement arguments using `authorize_correction`, then publish
them as the importer. To resolve a co-located fact from private provider or
no-send evidence, use owner-only `resolve_local(tenancy, id, charged_at,
not_dispatched)` and reconcile any copies to the same fact.

When calls are reconciled and every reserve has been released, the owner can
close a stopped retained source using `close_source(tenancy, alias, revision)`.
The closed revision keeps any confirmed current-month charges in the projection
and has no recurring observation requirement. If new relevant activity is
found, `reopen_source(tenancy, alias)` places a hold and requires current facts
and a fresh attestation. Record private evidence for all closures and corrections.

## Hold for independent cleanup

1. As owner call `berth_request_activity.hold(tenancy)` and commit. Publication,
   approval and provider reservations use the same tenancy lock. The hold
   blocks new managed provider reservations. Check for reservations committed
   just before the hold and drain any in-flight sends before beginning
   independent cleanup.
2. Use the independently authorized cleanup path and keep its receipts
   privately. Account for all Object Storage calls, including any possible
   sends with uncertain outcomes. The independent provider access and separate
   owner receipt intake remain available during the hold. [Independent owner
   cleanup](../managed-bucket-teardown.md#independent-owner-cleanup).
3. Stop the independent writer after cleanup, publish its evidence, refresh the
   open sources and verify reserve and writer status again. Repeat the dated
   cutover attestation before managed admission resumes.

## Rollback

Place a hold, disable the managed schedule, and account for any committed
requests before changing deployments. Restore the separately staged read-only
artifact for user access. Preserve the normalized evidence and every native
ledger and delivery receipt. When staging an older managed candidate with its
prior grant verifier, revoke the new function grants from the managed reader
and writer. Keep its action and schedule paths disabled while its admission
mechanism lacks the PostgreSQL hold. Restore the matching projection grants
and repeat cutover checks when bringing this candidate back.

The local cutover and rollback rehearsal establishes behavior with synthetic
facts. Issue #210 governs live provider access.
