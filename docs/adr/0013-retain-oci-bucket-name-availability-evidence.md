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

Reserve the exact listing count after discovery under the tenancy lock. Each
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
