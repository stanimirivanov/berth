# Managed bucket teardown

Infrastructure offers a separate teardown approval on an exactly identified
managed bucket. The plan shows the instance, namespace, region, approval and
execution deadlines, and the request limit. The scheduled application checks
identity, objects, retained versions and unfinished multipart uploads before
conditional deletion. The approval uses at most seven requests from that
instance's original 40-request cleanup reserve. Review and execution can proceed
without a qualifying shared allowance reading.

Each provider request is recorded before dispatch. After an acknowledged
conditional DELETE, Berth checks absence with a single ListBuckets page scoped
to the saved namespace and compartment. It uses OCI's documented limit of
1,000 buckets, enforces a 1 MiB response bound, and requires a terminal page
with no entry for the saved name.
Berth records each successful response's OCI request ID and HTTP Date privately
with the corresponding committed request and retains the inspected revision on
the teardown. It compares these receipts before accepting removal. An
inconclusive absence check preserves the instance and request accounting. [OCI ListBuckets response](https://docs.oracle.com/en-us/iaas/tools/dotnet/latest/api/Oci.ObjectstorageService.Responses.ListBucketsResponse.html)

If a listing is incomplete,
the instance or revision changes, or OCI rejects deletion, see the dated reason
in Operation history. Clear the blocker in OCI and request a fresh plan in
Infrastructure. Berth does not delete objects, versions, or multipart uploads.
When Berth cannot establish the outcome of DELETE, it preserves the instance
and requires independent evidence to clear it.

## Independent owner cleanup

Place a [managed admission hold](trial/managed-request-activity.md#hold-for-independent-cleanup)
and drain any already committed hosted requests before reopening the separate
OCI cleanup path.

Use the separately authorized OCI owner access for the saved instance. Check
the saved provider bucket ID, ownership marker, namespace, region, compartment,
and revision before acting. Verify complete listings of objects, retained
versions (including delete markers), and unfinished multipart uploads. Resolve
any findings through OCI, then repeat the checks before authorizing a
conditional delete of the verified revision. If a previous DELETE may have
succeeded, reconcile its exact request and provider evidence before sending
another mutation.

Retain the provider request references privately for both the exact-revision
conditional `DeleteBucket` success (204) and the later complete, authenticated
`ListBuckets` success (200) at the saved scope. Record both provider observation
times. Bind this receipt to the saved teardown, managed instance, and original
provider bucket ID. Use the private-file
[owner receipt command](trial/managed-bucket-hosting.md#independent-owner-intake).
Replaying an identical receipt returns **Already recorded**. Conflicting
evidence preserves the existing result. The disposable PostgreSQL composition
gives this adapter a separate database login that can record evidence fields
and has no permission to alter scheduled state, leases or request accounting.
The adapter performs no provider calls.

A typed assertion, an uncertain DELETE response, an incomplete listing, or a
standalone 404 leaves the row in Infrastructure. Owner evidence leaves the
original hosted outcome and its budget accounting intact. See the
[independent owner evidence ADR](adr/0008-reconcile-in-berth-and-admit-independent-owner-evidence.md)
for the evidence contract. Keep private receipt details and credentials out
of History and shared logs.

## Local qualification

Set `BERTH_TEST_POSTGRES_PORT` to the port of a fresh disposable loopback
PostgreSQL instance with the repository's test database. Run these commands
serially from the repository root. Each suite installs and removes its own
fixture ledger.

```bash
pnpm test:bucket-provisioning-db
pnpm test:bucket-provisioning-browser
```

The Chromium suite serves the CSP-enabled static build beside the real
application HTTP handlers on loopback. It emulates the native Neon schedule
trigger with fixture headers and envelopes. It verifies that the application
rejects a missing invocation ID, a header and envelope mismatch, a wrong
trigger ID, and a stale schedule timestamp without making provider requests.
After provisioning approval, the owner context closes and the emulated schedule
creates and verifies the bucket. The fixture clock advances past provisioning
expiry. On sign-in the owner sees the same bucket and its dated verification
from the provisioning window. A separate teardown approval precedes the offline
teardown delivery, and another sign-in retrieves the linked report dated to
that later delivery.

The database suite exercises an independent provider session after hosted
inspection fails. It checks the same instance, verifies empty listings and the
revision, and uses the actual fixture DELETE and listing receipts as input to
the independent database login. For a focused run after `pnpm build`, use the
same disposable database port.

```bash
node --test --test-name-pattern='independent owner access' \
  dist/tests/integration/bucket-provisioning.test.js
```

This qualifies the local application workflow and independent cleanup with
fixtures. Packaging the native Neon schedule and Pages owner actions for
deployment, verifying gateway attestation, and confirming independent owner
fallback access remain preparation for live qualification in #210. The live
exercise requires separate approval, a qualified candidate, fresh verified
OCI storage and request headroom, verified Free-only eligibility, and verified
independent cleanup access.
[Live qualification issue #210](https://github.com/stanimirivanov/berth/issues/210)

The historical Partial / no-go verdict remains recorded.

## Qualification evidence for 2026-11-30

The local candidate was built and exercised from `f5ea5bf69803eec681f8d6726b8b2a92096a7915`.
This evidence entry records that source commit so the built artifacts can be
identified independently of this documentation commit.

The toolchain used Node 24.22.3, pnpm 12.16.1, PostgreSQL 17.12 in the
CI-pinned image, Playwright 1.65.1 with Chromium 159.0.8154.6, and Wrangler
4.168.0 with Pages compatibility date `2024-11-11`.

| Artifact | SHA-256 |
| --- | --- |
| Action-enabled Angular browser tree manifest | `50e22f3246b8a1ff0724855f1d80c22c0e1a6de693f66aa023ea9a1c3d1b6dbc` |
| Read-only staged Pages tree manifest | `1aefa7c4999dd1465768cc4eba47bede3010eced246b18a36d64ea15051f674b` |
| Read-only History Function ZIP | `a9c4278998589df2bc0e9059be2f698ac2e7b380a4220ead116d9d8d23c98895` |

Each tree manifest is the SHA-256 of the sorted relative file checksums. For
the action-enabled artifact, run the pipeline below from
`ui/dist/history/browser`. For the read-only artifact, run it from
`ui/dist/read-only` and replace `find .` with
`find browser functions edge contracts`. Build both artifacts first.

```bash
find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum | sha256sum
```

| Verification | Recorded result |
| --- | --- |
| `pnpm check:fast`, trusted baseline floor, and `pnpm check:dependencies` | Passed |
| `pnpm check` | Passed 345 backend, 74 harness, 92 Chromium and four staged read-only Chromium checks, including type, lint, secret scan and dependency audit gates |
| `pnpm test:coverage` | Seed 211 replay passed all 345 backend tests |
| `pnpm test:bucket-provisioning-db` | 56 passed, including late dispatch, idempotent Retry, cancellation, blocked teardown, reserve exhaustion, and independent scoped receipt admission |
| `pnpm test:bucket-provisioning-browser` | 8 passed, including loopback HTTP approval, both operations with zero owner browser contexts, re-entry after expiry, dated linked removal, and accessibility checks |
| Legacy process-death and security suites | Four fresh loopback databases and four shards, each 59 passed. Each shard selected 36 distinct sites for all 144. The suites and their runtime inputs were unchanged from the verified `9a91a7f` base |
| Wrangler Pages Functions build and loopback serve | Only History and Inventory route families. Saved links returned the static shell, missing assets and over-deep URLs returned 404, and calls without provider bindings failed closed |
| Chromium served by Wrangler | Saved-link component styles loaded with CSP hashes. An unlisted inline style triggered `style-src-elem` and did not apply |

The action-enabled and read-only initial bundles were 639.86 kB and
605.54 kB respectively. Both exceeded the existing 600 kB advisory
threshold. The staged read-only artifact retained its existing route and
control boundaries.

The local adapter uses a synthetic schedule envelope, synthetic OCI
receipts and restricted disposable database logins. It established durable
behavior through the application handlers. Live gateway attestation,
action-enabled deployment composition, current OCI allowance and account
evidence, live provider identity and removal, and independent owner access
qualification remain prerequisites or verification outcomes for #210.
The historical Partial / no-go verdict and 40-request cleanup reserve
remain in effect.
