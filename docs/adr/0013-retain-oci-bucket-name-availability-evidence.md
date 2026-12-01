# Retain OCI bucket name availability evidence

Qualify a proposed bucket name with a dated observation of its OCI namespace.
The contents of managed Inventory establish Berth's managed resource
identities. The refresh covers the tenancy root and every active compartment
in the configured home region because an external bucket can also collide
with the proposed name. The owner sees **No collision observed** as of the
observation time. OCI still enforces uniqueness at create time, and an
uncertain create outcome goes through reconciliation.

## Coverage and retention

Accept at most one active refresh per configured tenancy, home region and
namespace. Durable request IDs let overlapping starts and lost responses
return the original attempt. Only an accepted refresh supersedes the
previous attempt for current qualification. A pending or incomplete attempt
leaves new qualification Unknown, even while the previous complete list
remains fresh. Saved reviews keep their dated per-name evidence.

A refresh needs one complete hierarchy discovery then a terminal listing for
each required compartment, including the root. Exclude compartments explicitly
marked `DELETED`. A transitional or unknown lifecycle, missing coverage,
pagination or an invalid reply ends the attempt without qualifying names.
Cap discovery and listings at eight dispatches in total. The oldest qualifying
receipt starts the existing 15-minute freshness window. Keep the latest
complete list and any in-progress coverage server-side. Retain outcome,
coverage and receipt summaries and dispatch accounting for older attempts.

## Shared request accounting

Retain the complete discovery receipt and required listing count when the count
exceeds the cap or headroom cannot cover it. Reserve the exact listing count
under the tenancy lock only when the cap and headroom allow it. Each
eligible delivery can durably commit one provider dispatch, and a replay
cannot commit another. Recheck headroom and the applicable authorization
before each dispatch. An explicit diagnostic is available when monthly
headroom is Unknown, Always Free-only eligibility is current and complete
local and external activity confirms there is no active cleanup reserve. The
first durable diagnostic dispatch consumes the single UTC monthly slot.

An attempt ends ten minutes after acceptance or at UTC billing rollover,
whichever comes first. At the cutoff, saved status reports incomplete and
accounting releases unused capacity while preserving recorded dispatches.
The next shared ledger write persists expiry under the tenancy lock. Late replies
cannot qualify a name.

The local workflow and ledger are delivered in
[#261](https://github.com/stanimirivanov/berth/issues/261), with managed
delivery and lifecycle gates in
[#262](https://github.com/stanimirivanov/berth/issues/262). See the
[approved decisions](https://github.com/stanimirivanov/berth/issues/199#issuecomment-7313610657).

## Local database access

Apply `024_bucket_name_refresh.sql` before passing `{ nameRefresh: true }`
as the fourth argument to `postgresBucketProvisioning`. Grant local roles
access to `berth_bucket` and the refresh tables as follows.

- The read connection selects from `name_refresh` and `name_refresh_request`.
- The write connection selects from and inserts into the four active refresh tables.
  It updates attempt progress on `name_refresh` and settlement metadata on
  `name_refresh_request`.
- Settlement and independent removal select `id`, `tenancy`, `phase`,
  `period_start` and `expires_at` from `name_refresh` and `attempt`,
  `settled_at` and `deadline` from `name_refresh_request`. They update only
  `phase`, `gap` and `names` on `name_refresh` to persist expiry under the lock.

The [disposable fixture](../../tests/fixtures/bucket-provisioning.ts) shows
the local grants. Managed hosting uses migration 025 with the scope already
configured for OCI bucket provisioning. It shares the managed delivery receipt
across refresh, reconciliation, creation and teardown. Migration 025 folds
earlier refresh delivery receipts into that shared table. See the [managed
hosting procedure](../trial/managed-bucket-hosting.md) for role setup, release
gates and rollback.
