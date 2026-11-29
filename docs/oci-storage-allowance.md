# OCI allowances

Infrastructure reads the saved tenancy allowance observations from the owner-protected
`/api/inventory/oci-storage` route. Opening or refreshing Infrastructure reads
PostgreSQL through the allowance Function. Only the scheduled collector reads
OCI. The panel shows the reported bytes, source and observation time. When evidence
also qualifies the accounting cutoff, it shows remaining bytes under the
conservative decimal 20 GB Always Free allowance and the warning band. The managed bucket list and the hosting usage panel keep their own data.

## Storage evidence and limits

- The single OCI signing identity needs `inspect tenancies in tenancy` for
  `ListRegionSubscriptions` and `read resource-availability in tenancy` for
  `GetResourceAvailability`. The monthly Usage API query uses the same signer.
  Oracle documents `read usage-report in tenancy` for Cost Analysis and lists
  `USAGE_ANALYSIS_READ` among the permissions for the `USAGE_ONLY` query.
  Verify the applicable review-approved read policy before enabling monthly
  collection. This release requires no bucket or object permissions.
  [Cost Analysis API][cost-analysis] The same identity can receive separately
  reviewed, compartment-scoped lifecycle permissions in a write-enabled release.
- Configure the identity's tenancy OCID, user OCID, home region, key fingerprint
  and RSA private key in the server-only `BERTH_OCI_TENANCY`, `BERTH_OCI_USER`,
  `BERTH_OCI_REGION`, `BERTH_OCI_FINGERPRINT` and `BERTH_OCI_KEY` bindings.
- Set `BERTH_OCI_FREE_PLAN_EVIDENCE` to JSON containing the tenancy OCID
  (`tenancy`), home region (`region`), `plan` set to `always-free-only`, and
  `observedAt` as UTC with millisecond precision. Obtain the plan evidence
  from the owner's OCI Console and verify expired promotional credits and no
  paid upgrade. A generic Free Tier label can also describe a trial. The
  assertion expires after 24 hours. A value from the Limits API cannot establish
  eligibility. [OCI Always Free terms][free] · [OCI account status][billing]
- The collector requires exactly one READY subscription, matching the home
  region. It reads `object-storage/storage-bytes` at the tenancy OCID in that
  region. OCI describes the quota as regional total storage bytes and rolls
  subcompartments into the parent. Root scope includes storage outside Berth.
  OCI documents the integer usage field as rounded up. It also supplies a
  separate quota availability field. The panel measures the Free allowance
  using 20,000,000,000 bytes and the used field. Regional administrative quotas
  can impose additional restrictions. [Quota definition][quota] ·
  [Hierarchy rules][hierarchy] · [SDK response model][response]
- The Limits response's HTTP `Date` establishes when OCI served the observation.
  The collector accepts canonical IMF-fixdate in GMT, including a matching
  weekday, within the inclusive window from 30 seconds before collection started
  through the local observation time. The API exposes no accounting watermark
  or lag guarantee. The collector records the reported bytes with the
  missing-cutoff gap. The panel keeps remaining allowance Unknown and suppresses
  warnings until qualifying evidence is available. Live qualification must
  separately establish acceptable storage and request headroom.
  [HTTP Date format][http-date]
- Retained check #76 used 46,377 bytes and independently found a non-Berth
  Standard bucket of that size in an earlier inventory. The comparison did not
  exercise every tier or multipart accounting. It is the positive transport fixture,
  not current headroom. [Dated issue #76 evidence][historical]
- Missing qualifying evidence gives Unknown when there is no earlier reading.
  Fresh reported-only evidence also shows Unknown headroom. Expiry, failed
  collection, or failed saved read marks retained bytes Stale. The reported
  observation expires at the earlier of two hours after the OCI response time
  and expiry of the plan evidence.

## Monthly request and transfer evidence

- The collector queries `RequestSummarizedUsages` once for the configured
  tenancy. It groups daily usage by billed SKU and unit across compartments and
  services, starting at the current UTC month boundary and ending at the latest
  elapsed UTC day boundary. There is no elapsed day on the first day of a month.
  There is no request for the previous month. The request SKU is B91627 with a
  50,000 monthly Always Free allowance. [Cost Analysis API][cost-analysis] ·
  [OCI price list][prices]
- Oracle defines outbound transfer by the origin's pricing zone. The query
  includes B88327 (North America, Europe and UK), B93455 (APAC, Japan and South
  America), and B93456 (Middle East and Africa). Each zone has a first 10 TB
  monthly tier. A single reported zone can be shown as a dated subtotal across
  OCI services. Multiple reported zones leave the displayed transfer allowance
  Unknown. Current region subscriptions cannot establish historical billing
  scope. [OCI price list][prices] · [Oracle service descriptions][service-descriptions]
- Supported quantities are numeric `10K Requests` for B91627 and `GB` for the
  outbound SKUs. The collector rounds each daily decimal upward to a whole
  request or 0.001 provider GB before summing. It keeps the provider GB unit.
  It rejects ambiguous `GB Months`, missing units, overlapping or out-of-window
  rows, and paginated or saturated results. An absent meter or unqualified
  zero leaves usage Unknown.
- Cost Analysis data can appear up to 48 hours late. Its Usage API does not
  certify completeness through the query end or the last returned interval.
  The panel can show a subtotal and the end of the last reported interval.
  These readings have partial coverage, no accounting cutoff, and Unknown
  remaining allowance. Reported readings expire after two hours from the OCI
  response time or sooner at plan evidence expiry or the month boundary.
  [Cost Analysis API][cost-analysis]
- The saved contract supports a defensibly closed period-to-date cutoff with
  complete coverage. Synthetic fixtures exercise qualified amounts and warning
  bands. A qualified reading can establish headroom once its UTC billing period
  is current and both its observation time and accounting cutoff have arrived.
  It expires within 24 hours of observation and at the next UTC month boundary
  at the latest. A saved reading dated in the future can qualify when its time
  arrives without another read. A failed refresh keeps the dated prior reading
  Stale for that meter. One meter's failure leaves the other readings usable
  when they independently qualify.
- A fresh reading for a single applicable origin zone can show the fixed
  advisory 10,000 GB outbound allowance. Remaining allowance stays Unknown
  until the reading has a qualifying accounting cutoff. A missing, conflicting
  or stale scope leaves the applicable allowance Unknown. An earlier zone and
  its reported usage may still appear as a dated observation.
- Collector submissions couple the SKU to its meter and allow a complete
  reading with a cutoff, a provisional reading without a cutoff, or an
  unavailable result. The saved response can carry an older reading alongside
  a newer gap. PostgreSQL validates each submission and applies it only to the
  latest matching claim.

## Owner evidence for a missing required meter

Infrastructure offers a form for storage or monthly requests when the owner
has action access, no current reading qualifies for that meter, and no
known active collection is pending. Outbound transfer remains advisory.
Enter a conservative integer count in bytes for all eligible tiers across
the configured tenancy, or in whole requests for B91627 across the
configured tenancy for the current UTC billing month. Coverage includes usage
outside Berth. Use a Console or OCI usage report observation that establishes
complete accounting through a known cutoff. Report end or HTTP response
time alone cannot establish the cutoff. Attest complete coverage and confirm
any explicit zero. The original observation time and accounting cutoff must
be UTC timestamps with milliseconds. The form shows the current UTC billing
month using the Function's clock and takes the submission period from the
entered observation time. Keep the underlying evidence private.

The Function checks the configured tenancy, verified Always Free-only account,
scope, units, dates and period before recording the evidence. Storage expires
two hours after its accounting cutoff. Monthly requests expire 24 hours after
observation or at the next UTC month boundary, whichever comes first. Both
expire sooner if the plan proof expires. The database retains each meter
independently of scheduled collection. Repeated identical submissions keep the
first expiry. Different observations need a strictly newer cutoff and an
observation time at least as recent as the saved one. A qualified automatic
reading takes priority over the owner reading for that meter. A saved owner
reading can still qualify across pending or failed automatic collection, until
its own expiry. A saved collection result that explicitly reports unverified
account eligibility disqualifies owner readings. A dated owner reading that no
longer qualifies stays visible alongside any reported automatic usage. When
neither reading qualifies, headroom is Unknown and no warning applies. The
application exposes the typed result and its source via
`qualifiedOciAllowances(snapshot, serverTime)`.

The action-enabled artifact uses the same Owner access form. Bind a distinct
`BERTH_OCI_EVIDENCE_ACCESS_TOKEN` browser credential for the owner and a separate
`BERTH_OCI_EVIDENCE_UPSTREAM_TOKEN` in Pages. The latter matches
`BERTH_OCI_EVIDENCE_TOKEN` in the OCI allowance Function. The History browser
credential remains read-only. The action route accepts only same-origin
`POST /api/oci-allowance-evidence` with the action credential. The staged
read-only Pages root excludes this route and the browser hides the form.
Migration 017 requires the dedicated `berth_oci_evidence_runtime` login with no
granted roles. Bind its `BERTH_OCI_EVIDENCE_DATABASE_URL` in the allowance
Function. It can execute only owner evidence settlement. Use the same allowance
database as the read runtime. The action performs no OCI call.

## Collection provenance

The saved response keeps the latest scheduled slot (`attemptedAt`), its
separate last settled outcome (`gap`), and the retained observation (`reading`).
When available, `provenance.lastSettledAttemptAt` identifies the scheduled slot
that produced the settled outcome. `provenance.pending` carries the database
claim time and its deadline for an unsettled latest slot. Deliveries can lag
their scheduled slot, so the deadline starts at the database claim.

The panel labels retained evidence as the previous observation during a pending
collection. A fresh and qualified previous observation may still show its
remaining allowance and warning band. The observation keeps its original cutoff
and expiry. Each meter's retained gap is shown as a last settled result when
its settled slot is available. An expired or rolled-over observation keeps its
own freshness explanation. When the settled slot is unavailable, the panel
leaves the outcome unattributed.

A collection becomes overdue after ten seconds from claim. This covers the
collector's four-second bound, one second for a new database connection, two
queries of up to 1.5 seconds each during finish, and margin for dispatch and
cleanup. Overdue status marks a retained reading Stale and suppresses headroom
and warnings.
A new claim that replaces an overdue or unknown-age claim keeps the previous
observation Stale during collection. A finish can settle only its own latest claim.
During an Infrastructure visit, a timer or saved read that observes expiry,
rollover or an overdue deadline keeps that status for the retained observation
or claim after a clock rollback. A timer that wakes before an unobserved
deadline schedules another check. Clock transitions make no provider call or
saved read.

Earlier response shapes remain readable. A legacy row settled before upgrade
has a known scheduled slot. A legacy unsettled row has an unknown claim time,
deadline, and last settled slot. The panel displays its collection outcome as
unknown and treats any retained reading as Stale. In an earlier response with
no collection provenance, a slot without a gap is also unsettled if it has
no reading or the observation predates the slot.

## Local verification and release prerequisites

Run `pnpm build:oci-storage` to build the dedicated Neon bundle locally.
Run `pnpm test:oci-storage-db` with `BERTH_TEST_POSTGRES_PORT` set to a fresh
disposable loopback PostgreSQL instance to verify migration and slot admission.
Apply migrations 014 through 017 in order for the action-enabled release. Migration 014 expects a dedicated
`berth_oci_storage_runtime` login with no granted roles and only grants the
scheduled claim, settlement and snapshot functions. Migration 015 preserves
those grants. Migration 016 adds the optional monthly observations and keeps
the same runtime function signatures and permission boundary. Bind `BERTH_OCI_STORAGE_DATABASE_URL`, matching any
injected database URLs, and a dedicated `BERTH_OCI_STORAGE_TOKEN` for the
Function. Pages uses `BERTH_OCI_STORAGE_NEON_ORIGIN` and
`BERTH_OCI_STORAGE_UPSTREAM_TOKEN` with the existing owner access bindings.
Use a distinct upstream token from History and Inventory.

The schedule descriptor is hourly and disabled. Before enabling it in a
separately authorized release, bind its exact ID in `BERTH_OCI_STORAGE_TRIGGER_ID`
and verify that its Neon gateway strips caller-supplied invocation headers.
An authorized slot can make at most two signed OCI GETs and one signed read-only
Usage API POST within the same four-second deadline, plus bounded database
calls. A database claim suppresses duplicate delivery before OCI dispatch. The
collector makes one attempt per request, with a bounded response body and
redirects and pagination disabled.

[http-date]: https://httpwg.org/specs/rfc9110.html#http.date
[free]: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
[billing]: https://docs.oracle.com/en-us/iaas/Content/GSG/Concepts/console_topic-AccountCenter-Billing.htm
[quota]: https://docs.oracle.com/en-us/iaas/Content/Quotas/Concepts/resourcequotas_topic-Object_Storage_Quotas.htm
[hierarchy]: https://docs.oracle.com/en-us/iaas/Content/Quotas/Concepts/quota_policy_syntax.htm
[response]: https://github.com/oracle/oci-typescript-sdk/blob/v2.146.0/lib/limits/lib/model/resource-availability.ts#L17-L49
[historical]: https://github.com/stanimirivanov/berth/issues/76#issuecomment-7019614812

[cost-analysis]: https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm#using-the-api
[prices]: https://www.oracle.com/asean/a/ocom/docs/corporate/pricing/oracle-paas-and-iaas-global-price-list.pdf
[service-descriptions]: https://www.oracle.com/contracts/docs/paas_iaas_universal_credits_3940775.pdf
