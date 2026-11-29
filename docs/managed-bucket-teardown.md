# Managed bucket teardown

Infrastructure offers a separate teardown approval on an exactly identified
managed bucket. The plan shows the instance, namespace, region, approval and
execution deadlines, and the request limit. The scheduled application checks
identity, objects, retained versions and unfinished multipart uploads before
conditional deletion. The approval uses at most seven requests from that
instance's original 40-request cleanup reserve. Review and execution can proceed
without a qualifying shared allowance reading.

Each provider request is recorded before dispatch. If a listing is incomplete,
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

Preserve the successful conditional delete receipt tied to the bucket ID
and revision, followed by complete, authenticated absence evidence at the
recorded scope. Pass the dated proof to the managed workflow's restricted removal ledger
through `recordVerifiedRemoval`. This evidence-only path uses separate
database credentials and makes no provider calls. An ambiguous response, incomplete listing, or standalone `404` leaves
the row in Infrastructure. See [independent owner evidence](adr/0008-reconcile-in-berth-and-admit-independent-owner-evidence.md)
for the evidence contract. Keep private receipt details and credentials out
of History and shared logs.

The local application fixture exercises the separate approval, execution, and
trusted removal intake with disposable PostgreSQL and a synthetic provider.
Deployment and live qualification require separate authorization. The historical
Partial / no-go verdict remains recorded.
