# Fixture-only D1 management

Issue [#245](https://github.com/stanimirivanov/berth/issues/245) qualifies the
management boundary for one empty, unbound database with an intercepted
Cloudflare transport. The D1 application owns the port and the caller retains
the CREATE receipt. The adapter pins a single account and intended provider
name. The existing OCI verdict and cleanup reserve are unchanged.

## Provider selection

In the pinned `@alchemy.run/cloudflare@2.0.0-beta.86`,
`src/D1/Database.ts` implements a `read` path that can adopt by name when it
has no output. Its `reconcile` path can fall back to a name after a cached UUID
returns `DatabaseNotFound`, and can relist and adopt after an
`InvalidProperty` create result. Its `delete` trusts the account and UUID in
that output and suppresses `DatabaseNotFound`. The underlying Distilled D1
operations also expose retry policy. An inventory guard alone leaves the
name-adoption paths after a race or a lost response. Berth uses a narrow
one-shot HTTP adapter for this capability.

## Scope and evidence

- CREATE takes the trusted caller's Free-plan finding for that account and
  reads one unfiltered page sized to the Free-plan database limit. Exact
  pagination counts and distinct, complete identities establish coverage
  when the page has no continuation. Incomplete inventory, a collision or a
  full account stops before CREATE.
  The provider's explicit D1 quota refusal remains a separate outcome and
  needs no cleanup request.
- Successful CREATE evidence comes from the response to the pinned account
  URL and includes the requested name and a valid UUID absent from the
  preflight inventory. The API result has no required account echo. The
  adapter checks any echo it receives and forbids redirects. A missing,
  contradictory or malformed response leaves a possible dispatch uncertain.
- GET and DELETE use only the UUID in a retained CREATE receipt within the
  configured scope. The trusted caller's teardown evidence binds verified
  emptiness and write exclusion to the same identity through deletion.
  A fresh exact GET verifies the target before the DELETE dispatch. A
  provider DELETE acknowledgment and exact-UUID absence are distinct
  observations. A DELETE refusal after the identity preflight requires a
  later observation to establish absence. Closing teardown with independent
  provider evidence is part of the later durable slice.
- A port call has a five-second deadline and follows any earlier caller
  cancellation. CREATE and DELETE each allow at most one mutation dispatch.
  The Node HTTPS client opens a direct connection for each request and
  leaves redirects and HTTP 421 unresolved. The fixture suite counts writes
  at the socket boundary. Each response body is bounded to 64 KiB and 128
  chunks. Duplicate JSON members invalidate the reply. Outcomes carry fixed
  labels for provider refusals, unknown reads and uncertain writes. The API
  token and raw provider diagnostics stay within the transport.

## Disposable lifecycle ledger

Issue [#247](https://github.com/stanimirivanov/berth/issues/247) runs the
application against a fresh loopback PostgreSQL service with the actual
management adapter and intercepted requests. Provisioning and teardown have
separate approval IDs, fixed windows and request budgets. Each scheduled
approval gets one durable execution epoch. Every possible provider request
has a committed reservation, and settlement checks the epoch and database
clock. The reconciliation path can spend one remaining request on an exact
UUID lookup after positive synthetic correlation ties that UUID to the
original CREATE dispatch. Once a DELETE acknowledgment is saved, the
original or restarted delivery can charge the single final account listing
within the same approval window and epoch. Only the reservation winner can
settle that listing.

Teardown retains scoped emptiness and write exclusion evidence. An
independent fixture owner uses a separate authorization window and provider
identity, then submits an exact DELETE acknowledgment and a later complete,
authenticated account listing through an evidence-only PostgreSQL login.
After the hosted window expires, an owner may pair one independently authorized
account listing with the retained hosted acknowledgment. Intake verifies the
saved dispatch ID, acknowledgment time, exact UUID and owner listing window.
This evidence resolves Inventory while preserving the scheduler's dated outcome
and request accounting. Inventory stays visible until coverage establishes
removal of the exact UUID.

Run `BERTH_TEST_POSTGRES_PORT=<loopback-port> pnpm test:d1-lifecycle-db` with
fresh disposable PostgreSQL and the standard fixture credentials. The SQL
fixture lives in `sql/d1-lifecycle.sql`. The fixture executor is trusted to
use the ledger adapter for request ordering, authorization and settlement.
PostgreSQL also prevents replacing a recorded epoch, reducing its request
count or reopening a settled outcome. The independent owner login can only
submit evidence through the intake routine. Synthetic correlation, owner
listing provenance and write exclusion are trusted fixture inputs. Live
Audit correlation, write exclusion and account qualification require separate
evidence.

## Native schedule candidate

Issue [#251](https://github.com/stanimirivanov/berth/issues/251) composes a
native Neon handler with the existing lifecycle, an injected SQL connection and
an intercepted D1 adapter. It adds no deployment entry point or D1 credential
binding. The handler accepts only `POST /scheduled` behind Neon's authenticated
gateway. It matches the native invocation header to the bounded v1 envelope and
the configured trigger. The host binds one preapproved operation ID. The request
does not choose an approval or a provider target.

PostgreSQL samples its clock after locking the operation. An occurrence must be
at or after both authorization and window opening, at most five minutes old and
at or before the sampled time. The operation must still be eligible before its
window closes. A single transaction inserts the SHA-256 invocation receipt
and issues or resumes the operation's execution epoch. The hosted response
contains no operation details. Old deliveries leave the receipt and request
counts unchanged. A new eligible occurrence can charge the single final
listing after a saved DELETE acknowledgment, within the original epoch and
request budget.

Install `sql/d1-scheduler.sql` once after `sql/d1-lifecycle.sql`, including the
schedule receipt table. Use the owner of the disposable schema and its tables
with authority to create a role. The additive transaction preserves existing
approvals, requests and receipts. It creates `berth_d1_scheduler` with
`NOLOGIN`, no password and no role membership. The loopback integration fixture
enables LOGIN with a generated credential for the lifetime of the test. The
fixture executor still approves and reads operations. The independent evidence
login still submits cleanup proof through its own routine.

The native candidate connects as `berth_d1_scheduler`. Every database write
runs through one of four owner-installed routines for claim, reservation,
DELETE acknowledgment or settlement. Each routine checks the session login,
role switching and effective grants before locking and updating the ledger.
Role membership, administrator attributes, permanent schema creation and
grants outside the scheduler's allowlist on Berth tables, views or routines
close the write path. The scheduler's direct grants are read-only and expose
operation IDs and whether independent owner removal evidence exists.

The routines bind each reservation and settlement to the active epoch and
approval window. They charge requests in order, record the first acknowledgment
after a DELETE reservation, and require three teardown reservations and the
acknowledgment before settling verified removal. A successful CREATE settlement
requires a reserved CREATE and an ownership receipt matching the approved account
and name. The provider adapter supplies the result of each external request.
PostgreSQL validates the retained evidence and lifecycle progress.

Any future deployment needs a separately provisioned secret for a direct
scheduler login and a separate, qualified provider transport. The existing
[Neon proof](d1-neon-schedule-evidence.md) qualified gateway attestation and retry
behavior without D1 access. The durable replay fence and interrupted DELETE
continuation have local PostgreSQL coverage. The partial/no-go verdict and OCI
#210 hold remain in force.

## Local owner journey

Run `BERTH_TEST_POSTGRES_PORT=<loopback-port> pnpm test:d1-fixture-browser`
with fresh disposable PostgreSQL and the pinned Chromium installation. The
suite stages and checks both release variants and a separate D1 fixture
artifact under `ui/dist/d1-fixture/ui`. The fixture uses the existing Owner
access session and saves D1 selections as `/operations?d1=<operation-id>`.
Two separately reviewed approvals produce distinct History links. The local
test actor closes Chromium before delivering each approval and replay to
simulated Neon, then opens the saved link in a fresh Chromium instance. Both
loopback listeners and the disposable ledger span those browser launches.
Normal release builds omit the D1 controls and route.

In the successful path, the intercepted hosted executor sends five requests
including one CREATE and one DELETE. In the failure path it sends four,
including one CREATE and one failed DELETE. A second fixture identity sends
three independent owner requests, including one DELETE, for that failure
path. Each final listing includes a different UUID with the same name.
Inventory removes the original instance only after verified absence of its
UUID. The independent cleanup path preserves the hosted outcome and its
two charged teardown requests.

From `ui/dist/d1-fixture/ui`, compile the fixture-only Pages Functions with
the [read-only Wrangler pin](read-only-release.md#prepare-the-candidate).
The `browser/` assets carry generated static CSP hashes. The staged D1
handler requires an injected transport, which the Chromium harness maps
onto a second loopback listener. It has no default upstream. The owner
evidence login and native schedule simulation stay outside Pages and the
browser.

[Cloudflare D1 limits](https://developers.cloudflare.com/d1/platform/limits/) ·
[D1 error codes](https://developers.cloudflare.com/d1/observability/debug-d1/#api-error-codes) ·
[Inventory](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/list/) ·
[Create](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/create/) ·
[Delete](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/delete/)
