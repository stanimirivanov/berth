# Narrow OCI bucket provider — issue #8

This is an offline contract-tested provider, not a deployed OCI workflow. It uses
Alchemy's public `Resource`, `Provider.succeed`, `Plan.make`, `Plan.destroy` and
`apply` APIs. The tests exercise the actual pinned engine with in-memory state,
a fake OCI service, and the actual pinned SDK with an injected HTTP transport.
No OCI resources or credentials are used by these tests.

## Contract

- Inject the saved immutable ledger intent: operation, server-generated marker,
  derived bucket name, namespace, compartment and attested home region.
- `makeBucket().plan()` returns the exact private Standard create proposal without
  requests. Alchemy planning may inspect existing resources but does not create or
  delete them. Apply checks again before mutation.
- Create stamps both operation and marker tags. Versioning and auto-tiering are
  explicitly disabled; events are false; omitting a KMS key selects Oracle-managed
  encryption. Reads reject public access, replication, read-only replica state,
  customer keys, lifecycle policies, retention rules and preauthenticated grants.
  Missing required safety metadata fails closed.
- Persist provider OCID, ETag, operation and marker. A matching name or marker
  without the saved provider identity is insufficient for adoption. Replacement,
  intent mismatch and unexpected configuration stop the operation.
  Bucket identity evidence requires a commercial-realm
  [OCID](https://docs.oracle.com/en-us/iaas/Content/General/Concepts/identifiers.htm)
  with an empty or populated region slot and a nonempty unique ID.
- A complete authenticated HTTP 200 compartment listing proves absence when it
  returns an empty bucket array without an `opc-next-page` header. An empty
  continuation header still indicates incomplete evidence.
- Delete verifies ownership and configuration, checks objects and multipart uploads,
  fetches a fresh revision, then sends `if-match`. A changed revision, nonempty
  bucket, 409 or 412 stops deletion; there is no unconditional retry or content
  sweep. A final authenticated empty listing confirms removal. Failure of that
  final read leaves completion unverified.

The [OCI bucket guide](https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/managingbuckets.htm)
and [IAM permission reference](https://docs.oracle.com/en-us/iaas/Content/Identity/Reference/objectstoragepolicyreference.htm)
explain the provider controls and permissions. `BUCKET_CREATE` does **not** enforce
private-only creation or a one-bucket cap. IAM is not a spending cap. The dedicated
empty compartment, application validation, dispatcher budget and owner allowance
attestation remain necessary. Existing `BUCKET_READ` and `OBJECT_INSPECT` trial
grants cover these inspections; no policy expansion is included here.

## Dispatcher and live integration obligations

1. Construct `safeBucketSdk` using a signed, single-send transport, with retries
   disabled and no SDK debug logger. The wrapper removes service error bodies and
   identifiers before the SDK's retry diagnostics. Close the client after use.
2. Pass that SDK to `bucketClient` with the attested home region and an implementation
   of `BudgetedDispatcher`. Every SDK request, including each read, goes through
   `dispatch`. The adapter enforces per-request `NoRetryConfigurationDetails` and
   prevents a dispatcher from invoking a callback twice.
3. The dispatcher must reserve **and commit** one request in the operation ledger
   before invoking the callback. Duplicate/missing reservations must not invoke it.
   Carry the immutable lease generation and bounded action attempt. Do not wrap the
   SDK in a retrying HTTP transport. A callback is one send, not a logical operation.
4. Preserve pending mutation intent on ambiguous failures or process interruption.
   Provider exceptions contain fixed categories only. Do not log the original
   dispatcher error or settle an ambiguous create/delete as successful. A provider
   read alone is not permission to replay an unresolved mutation.
5. Inject `bucketProvider(intent, client, true)` for destroy planning/apply. It
   charges inspection to `inspect_cleanup` and refuses reconciliation/creation.
   Ordinary planning/apply uses the default mode and `inspect`. Delete always uses
   cleanup inspections and `delete_bucket`. Exhausting normal budget must not
   consume the protected cleanup reserve.
6. Record authenticated absence evidence separately before completing the operation.
   The cleanup provider permits already-absent resources; the ordinary provider
   refuses to recreate a saved resource that disappeared.

The concrete ledger-to-dispatcher wiring, OCI payload support in the currently
synthetic-only fenced state validator, and hosted orchestration are later work.
Do not deploy this provider by bypassing those gates. Lost create responses require
explicit reconciliation of saved intent, remote identity and pending mutation;
there is deliberately no automatic adoption/recovery command in this slice.

Conditional deletion is verified here at the SDK serialization and fake-service
boundaries. Live OCI revision behavior, permission denials, eventual consistency,
usage/headroom and teardown evidence remain required at gated live acceptance.
ETag preconditions do not fence external administrators or prevent concurrent
object uploads; the service's nonempty rejection is the final protection. External
mutation or delayed listing may conservatively stop the trial for reconciliation.

## Local verification

```bash
pnpm build
node --test dist/tests/oci-bucket.test.js
pnpm check:fast
pnpm check
```

The focused suite covers exact proposal/markers, ownership and configuration drift,
authorization/unavailability, uncertain creation/deletion confirmation, budget denial,
no hidden retries, conditional header serialization, revision/nonempty rejection,
redacted diagnostics and public Alchemy plan/apply/destroy with cleanup-only budget.
These results are not live cloud acceptance evidence.

Verification on 2026-11-13: `pnpm check` passed (80 application tests, 18 harness
checks, strict types/lint, Neon probe bundle and secret scans). The 11 provider
contracts include actual SDK serialization and Alchemy lifecycle checks. Inverting
the fresh-revision guard caused three tests to fail; restoring it returned the suite
to green. The dependency audit retains seven moderate and one low findings, with no
high/critical findings and no dependency changes in this issue.

## Opt-in metadata contract — issue #57

OCI GetBucket exposes `autoTiering` as an optional `fields` selection in the pinned
SDK's `GetBucketRequest`. CreateBucket returning `Disabled` does not imply that a
later ordinary GET includes that setting. The shared budgeted `bucketClient.get`
now explicitly requests `GetBucketRequest.Fields.AutoTiering`, including the fresh
read immediately before conditional deletion. This adds no request, retry or
budget unit; it changes the query on the existing metered request.

Validation still requires the explicit `Disabled` value. Missing, unknown and
`InfrequentAccess` values fail with the existing safe `BucketFailure` category
`configuration`; ownership, revision and all other configuration checks remain
unchanged. The hosted SQL reason remains the existing generic reconciliation
category; this fix does not widen its public/schema diagnostic vocabulary.

`tests/oci-bucket-metadata.test.ts` exercises the real pinned SDK over a local
transport that returns the field on create and omits it on GET unless selected.
The regression first failed at the post-create read, then passed through read and
conditional teardown. It checks all three bucket GETs, one reservation per send,
cleanup-only dispatch and strict rejection of unsafe/missing settings. The shared
`FakeOci` now models optional field selection too, so object/executor/recovery
fixtures cannot silently conceal the same omission.

This code-only correction follows the [recorded live failure and manual recovery](https://github.com/stanimirivanov/berth/blob/7995f46/docs/trial/live-results.md#hosted-failure-and-bounded-owner-recovery)
in draft PR #50. It does not change that partial/no-go verdict, prove hosted
teardown or authorize another trial. The one-use exception remains consumed;
no cloud credentials, deployments or resources are used by these tests.

Verification for #57 on 2026-11-15: `pnpm check` passed (158 application tests,
28 harness tests, types/lint, bundle, secret scan and advisory gate). Disposable
loopback PostgreSQL setup and all 19 executor/admission tests passed. All three
existing interrupted object-deletion cases passed at 35/40 cleanup requests;
the full crash matrix was not rerun locally, and its CI coverage is unchanged.
The live executor bundle also built locally; nothing was deployed. Existing seven
moderate and one low dependency advisories remain, with no high/critical findings.

## Signed binary transport correction — issue #81, 2026-11-20

The November 20 PUT failure is reproducible offline at the **production signed
transport**, before its fetch callback is reached. The previous SDK lifecycle
proof injected HTTP directly into `safeBucketSdk`; it exercised serialization but
omitted `boundedObjectSdk` and the actual signer. That omission concealed this bug.

The pinned Object Storage SDK passes `forceExcludeBody=true` to `HttpClient.send`
for PutObject. Our adapter dropped that second argument and called the signer with
its default body mode. The pinned signer's text-body reader rejects the fixed
`Uint8Array` before sending. Forwarding the SDK's flag fixes that path without
converting binary bytes to text or changing SDK/retry versions. Other methods keep
their normal signing mode; the JSON POST control verifies its body hash and required
body headers, including non-ASCII data.

This follows the pinned `oci-common` `HttpClient`/`RequestSigner` interface and the
Object Storage client's PutObject call. Oracle describes the PUT signing exception
in [Request Signatures](https://docs.oracle.com/en-us/iaas/Content/API/Concepts/signingrequests.htm#ObjectStoragePut).
The SDK still owns the signing algorithm/header selection; the adapter does not
implement custom crypto or globally disable body signing. TLS, create-only PUT,
fixed metadata/bytes and the subsequent SHA-256 read verification remain intact.

### Failing-first proof and bundle coverage

`tests/oci-signed-upload.test.ts` first failed with zero HTTP sends and the original
client. A test through Neon's official bundler also failed on that exact baseline;
restoring the flag forwarding made both pass. The archive test retains the real
live root, adding named exports only in a **test-only entrypoint** to reach its
production modules. It is not byte-identical to a deployed archive, a fake SDK,
a new runtime route or a hosted probe. No credentials/environment are bundled.

The test archive uses the real signer and SDK over the no-network HTTP model. It
creates, uploads, verifies SHA-256, resumes from a copied receipt with a fresh SDK,
then conditionally deletes object and bucket. Independent RSA verification checks
request signatures; JSON body hashes are checked when signed. Every wire send has
one dispatcher reservation. Observed normal **23/160**, cleanup **24/40**; exactly
one PUT and two revision-bound DELETEs. Existing unsigned SDK/negative ownership
controls remain, rather than being replaced by this success case.

### Bounded diagnostics, unchanged settlement

The adapter emits only fixed preparation/signing/send categories. The provider
boundary logs `berth.oci.request-failure` with the fixed action and stage; errors
outside those recognized categories report `unknown`. Original exception text,
provider bodies, URLs, credentials, signing headers and causes are not copied.
Tests cover deadline preparation, signer failure, attempted-send failure, an SDK
construction failure, and a provider rejection containing a synthetic secret.

These stages are **diagnostics, not durable proof of non-dispatch**. No SQL,
settlement branch, reserve, attempt limit or deadline changes. Transport/signing
failures still produce the existing `unknown-outcome`; a definite HTTP 403 retains
`forbidden`. Budget reservations remain spent even when the injected send count is
zero. Unknown/late writes remain subject to the original positive reconciliation
rules; no old PUT is retroactively cleared from this offline reproduction.

Focused reproduction/controls:

```bash
pnpm build
node --test dist/tests/oci-signed-upload.test.js \
  dist/tests/oci-sdk-lifecycle.test.js dist/tests/oci-bucket.test.js \
  dist/tests/live-executor.test.js
```

Full recovery/security verification uses only the existing disposable loopback
PostgreSQL fixture. Canonical gates and `pnpm build:live-executor` remain required.
The [live partial result](live76-results.md) and
[read-only owner reconciliation](reconciliation83.md) remain historical/live evidence,
not successes supplied by these tests. Nothing is deployed, no live credential is
read, no cloud API is called and no expired operation is resumed by this change.
Issue #80's separate control-body defect and current owner closeout remain pending.

Final local verification: all 27 focused SDK/provider/executor tests passed;
`pnpm check` passed with 172 application and 30 harness tests, lint/types,
architecture/docs sensors, runtime bundle, secret scan and the unchanged audit
gate. The full disposable PostgreSQL recovery/security suite passed all 158 tests
without skips, retaining the process-death matrix and interrupted teardown checks.
`pnpm build:live-executor` also passed without deployment. The audit still reports
seven moderate and one low advisory, with no high/critical findings.
