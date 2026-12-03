# Held OCI Setup verification

Migration `031_held_oci_setup_verification.sql` installs the managed ledger
authority for issue [#285](https://github.com/stanimirivanov/berth/issues/285).
Use it with the existing [request activity cutover procedure](managed-request-activity.md).
The [Setup integration and rollout](https://github.com/stanimirivanov/berth/issues/286)
owns provider dispatch, credential custody, the operator workflow, and activation.

## Owner authorization

Use the PostgreSQL owner role for authorization, drain evidence, and exact
accounting adjustments. Bind `bind_oci_verification(tenancy, authority, region,
namespace, observed_at)` to the privately verified managed OCI tenancy, home
region and namespace. This call attests an Always Free-only account observation
from OCI Console. Use its actual UTC observation time. Renew it when necessary.
The pin is immutable and the observation expires after 24 hours. Authority
matches the pinned managed ledger identity returned by
`berth_setup_control.active_revision(tenancy, 'oci')`.

Commit `berth_request_activity.hold(tenancy)` before authorizing a window. Stop
managed dispatch and the independent dispatch paths used for the existing
cutover attestation. Refresh all open sources under the hold. Verify the
cutover checks and add `managedDispatchDrained: true` to the same checks object
for window authorization and drain. Use the actual time the checks were
completed. The checks must follow the latest retained source publication,
source closure, or local request resolution. PostgreSQL also checks for
managed provisioning, teardown, Retry, verification and name-refresh claims
that could still be used at the time of the checks.

As owner, call `berth_setup_control.authorize_oci_verification` with the
following positional arguments.

| Arguments | Binding |
| --- | --- |
| `tenancy, authority, window, attempt` | Exact pinned authority and two fresh UUIDs for one owner intent and attempt. |
| `intent` | `saved-target`, `reconnect`, and `rotate-key` each allow two Object Storage sends. `first-selection` and `replace-target` each allow four. |
| `candidate, credential_version, compartment, expected_revision` | Opaque candidate and credential version UUIDs, exact compartment, and expected OCI pointer UUID or null. For selection, the compartment can be null until the final bucket read. |
| `deadline, checked_at, checks` | UTC owner cutoff and dated stop checks. |

The result is `authorized`, `binding-unavailable`, `hold-required`,
`window-in-use`, `drain-required`, `revision-changed`, `invalid-intent`, or
`headroom-unavailable`. Only one window can remain undrained for a tenancy,
including after timeout or a replacement hold. A new window requires a new
owner authorization. The limit covers the full cap before opening. Each new
permit rechecks the verified account, qualified OCI request meter, complete
source coverage, managed and Setup request activity, and unused reserves under
the managed tenancy lock. The dispatch window ends at the earliest applicable
owner, evidence, and UTC month cutoff, within 15 minutes of authorization.
Only name refresh has a diagnostic exception.

## Restricted Setup SQL contract

Use a dedicated `berth_setup_verification` login for the bridge. The migration
creates it with `NOLOGIN NOINHERIT`. Enable it only for the companion
deployment, on the pinned database through the existing direct verified TLS
and SCRAM channel binding requirements. The owner and `berth_setup_target`
keep separate credentials and responsibilities.

Each bridge call starts with `tenancy, authority, window, attempt`. Use a
parameterized autocommit statement at read committed isolation. A dispatch
decision is usable after the statement has committed and the bridge has received
the complete result. Treat an incomplete SQL response as lost and replay the
exact call to learn its state.

| Function and trailing arguments | Contract |
| --- | --- |
| `claim_oci_verification_read(step, compartment)` | `dispatch` identifies the receipt UUID, fixed operation, verified scope, UTC deadline, and conservative `remainingMs` at the database. `replayed` returns the receipt and saved outcome, which is null while unsettled. `unavailable` confers no authority. |
| `record_oci_verification_read(receipt, outcome, charged_at, receipt_digest)` | `ok` or `failed` requires a qualified charge timestamp and the lowercase SHA-256 digest of the OCI request ID. Use `unknown` with null charge and digest for an unqualified result. A recorded failure or late result seals the window and preserves its debit. A qualifying final bucket result accepted before its cutoff seals the window and commits proof with the receipt. Reuse identical accepted arguments to obtain `recorded` after a lost response. A qualifying receipt can still reconcile an unknown debit after sealing. |
| `finish_oci_verification()` | Returns `verified` for the committed successful verification, including after the dispatch cutoff or a lost response. An early call returns `verification-incomplete`. |
| `seal_oci_verification()` | Fences dispatch and releases the unspent cap. Seal after abandonment or timeout and before owner drain. |
| `oci_verification_proof()` | Returns the exact candidate, credential version, expected revision, target coordinates, window, intent and hold identity. `reattested` records whether the original hold reopened under the owner procedure after drain. Proof expires 15 minutes after verification. A replacement hold invalidates the proof. |

Migration `032_oci_setup_activation.sql` adds `oci_setup_status(tenancy,
candidate)` to the verification role. It returns the pinned scope, active
runtime and custody references, and the latest durable window and read status
for that candidate. The Pages bridge checks the exact authorized intent, key
version and predecessor before claiming. Bounded Identity reads for discovery,
search and target checking run inside the same permit deadline. Setup keeps
the permit unsettled while those reads are in flight.

After validating the final bucket response, Pages stages the immutable
encrypted D1 candidate and target before settling the read. The separate
`berth_setup_target` login executes `activate_oci_verification` to publish the
exact staged version under the tenancy lock. The transaction verifies the
original hold, fresh proof, expected runtime revision and expected prior
custody. Target changes also check active operations and unresolved writes.
Successful same-target activation advances Setup custody without changing
the runtime revision. Verification of an unchanged saved key can advance its
verified time during the original hold. Exact committed replay succeeds even
after proof expiry. The older generic activation function accepts Neon only.

The bridge permits only these Object Storage steps. The first two are optional
during first selection or replacement. The final two are required for proof.

| Step | Fixed provider operation |
| --- | --- |
| `discovery-namespace` | Signed `GET /n` in the pinned home region, with no compartment parameter. |
| `search-namespace` | The same GetNamespace read after discovery, for one exact-name search scope check. |
| `verify-namespace` | The same GetNamespace read for final verification. |
| `verify-buckets` | Signed `GET /n/{namespace}/b?compartmentId={compartment}&limit=1` for the exact target compartment. |

Supply the compartment argument only for `verify-buckets`. Once a step has
a receipt, replay cannot issue another permit. A previous unsettled or failed
step prevents advancement. Subtract the entire elapsed SQL round-trip from
`remainingMs` using a monotonic clock, and start no request if the resulting
budget is exhausted. Limit each provider call to the remaining budget and one
send. PostgreSQL gives each permit at most ten seconds. The integration validates the expected OCI responses before recording a
qualified result.

## Drain, re-attestation and accounting

After sealing, the owner calls `drain_oci_verification(tenancy, authority,
window, checked_at, checks)` after checking the stopped dispatch paths.
At the time of the checks, each permit must have a recorded qualifying receipt,
an exact owner resolution, or an expired deadline. Expiry ends dispatch
authority and the owner still supplies the dated drain checks. Then use
`berth_request_activity.attest` with its existing checks object to reopen
managed admission. It rejects a check that precedes the Setup drain.

Native reads retain their exact step, operation provenance and receipt
identity. The projection includes a confirmed charge after the qualified
meter cutoff and carries an uncertain possible send through UTC rollover.
Known reads alone do not block later activation after drain. Imported
unclassified requests retain their existing handling. The owner can record
exact per-send charge or no-send proof with
`resolve_oci_verification_read(tenancy, authority, window, receipt, charged_at,
not_dispatched)` after sealing. Preserve the underlying evidence privately.
If retained sources copied the read, reconcile each matching copy with the
same disposition. Conflicting copies leave request headroom unavailable.
A charge or no-send disposition never substitutes for successful verification.

Run the disposable PostgreSQL lifecycle suites for local verification. The
workflow in this contract does not confer live provider or rollout authority.
