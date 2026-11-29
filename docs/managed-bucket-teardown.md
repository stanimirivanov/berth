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
provider bucket ID. Submit it through the managed ledger's
`recordOwnerTeardownEvidence` adapter in the local application composition.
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

The local application fixture exercises the separate approval, execution, and
owner evidence intake with disposable PostgreSQL and a synthetic provider.
Hosted deployment, the production independent intake entry point, and live
qualification are tracked by [#209](https://github.com/stanimirivanov/berth/issues/209). The historical
Partial / no-go verdict remains recorded.
