import {
  type BucketPlanReview,
  type BucketReviewBlocker,
  bucketRequestLimits,
  type KnownHeadroom,
  type RequestHeadroom,
  type UnknownHeadroom,
} from "../../../contracts/bucket-review.ts";
import { isBucketName } from "../../../contracts/bucket-review-path.ts";
import {
  accountEligibilityUnverified,
  decodeStorageSnapshot,
  type MonthlyReading,
  monthlyAllowance,
  qualifiedOciAllowances,
  type SavedOwnerReading,
  type StorageReading,
  storageAllowance,
  usagePeriod,
} from "../../../contracts/oci-storage.ts";
import { eligibilityExpiry, isStorageTarget } from "../oci-storage/contract.ts";
import {
  type BucketReviewReader,
  bucketEvidenceAgeMs,
  type RequestActivity,
  type ReviewEvidence,
} from "./contract.ts";

const entryId = /^[A-Za-z0-9_-]{1,128}$/;
const ledgerBound = 100_000;

/** Accept a canonical UTC timestamp, with invalid observations made unusable. */
function timestamp(value: string): number {
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString() === value
    ? stamp
    : NaN;
}

/** Give local name and accounting results a bounded review lifetime. */
function deadline(observedAt: string, now: number): number {
  const observed = timestamp(observedAt);
  return observed <= now && now < observed + bucketEvidenceAgeMs
    ? observed + bucketEvidenceAgeMs
    : 0;
}

/** Preserve distinct states while declining to project headroom from an old reading. */
function unavailableMeter(reading: unknown): UnknownHeadroom {
  return { status: reading ? "stale" : "unknown" };
}

/** Convert the qualified quantity to capped headroom while preserving overage for warnings. */
function headroom(
  used: number,
  limit: number,
  expiresAt: number,
): KnownHeadroom {
  return {
    status: "current",
    used,
    remaining: Math.max(0, limit - used),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

/** Account scope, billing boundaries and an overdue refresh can each end the current reading. */
function allowanceDeadline(
  reading: StorageReading | MonthlyReading | SavedOwnerReading,
  accountUntil: number,
  pendingUntil: number,
): number {
  return Math.min(
    Date.parse(reading.expiresAt),
    "periodEnd" in reading ? Date.parse(reading.periodEnd) : Infinity,
    reading.source === "owner" ? Infinity : pendingUntil,
    accountUntil,
  );
}

/** Count possible charges once and add only the unused portions of still-active reserves. */
function adjustedRequests(
  used: number,
  cutoff: string,
  activity: RequestActivity | null,
  now: number,
  meterUntil: number,
  externalObservedAt: string | undefined,
): RequestHeadroom {
  const period = usagePeriod(now);
  const activityUntil = Math.min(
    activity ? deadline(activity.observedAt, now) : 0,
    externalObservedAt === undefined
      ? Infinity
      : deadline(externalObservedAt, now),
  );
  if (
    !activity ||
    !activityUntil ||
    activity.periodStart !== period.periodStart ||
    activity.dispatches.length > ledgerBound ||
    activity.activeReserves.length > ledgerBound
  )
    return { status: "unknown" };
  const remaining = new Map<string, number>();
  for (const { id, requests } of activity.activeReserves) {
    if (
      !entryId.test(id) ||
      remaining.has(id) ||
      !Number.isSafeInteger(requests) ||
      requests <= 0 ||
      requests > monthlyAllowance.requests
    )
      return { status: "unknown" };
    remaining.set(id, requests);
  }
  const seen = new Set<string>();
  const through = timestamp(cutoff);
  const observed = timestamp(activity.observedAt);
  const periodStart = timestamp(period.periodStart);
  if (!Number.isFinite(through) || through > observed)
    return { status: "unknown" };
  let unreported = 0;
  let uncertain = 0;
  for (const {
    id,
    reserve,
    chargedAt,
    dispatchedAt,
    notDispatched,
  } of activity.dispatches) {
    const dispatched = timestamp(dispatchedAt);
    const charged = chargedAt === null ? null : timestamp(chargedAt);
    if (
      !entryId.test(id) ||
      seen.has(id) ||
      !Number.isFinite(dispatched) ||
      dispatched > observed ||
      (charged !== null &&
        (!Number.isFinite(charged) ||
          charged < dispatched ||
          charged > observed)) ||
      (reserve !== undefined && !entryId.test(reserve)) ||
      (notDispatched && charged !== null)
    )
      return { status: "unknown" };
    seen.add(id);
    const reserved = reserve === undefined ? undefined : remaining.get(reserve);
    if (reserve !== undefined && reserved !== undefined) {
      if (reserved === 0) return { status: "unknown" };
      remaining.set(reserve, reserved - 1);
    }
    if (notDispatched) continue;
    // A missing accounting identity may overlap the provider total; retain the charge conservatively.
    if (charged === null) uncertain++;
    else if (charged > through && charged >= periodStart) unreported++;
  }
  let reserved = 0;
  for (const balance of remaining.values()) reserved += balance;
  const effective = used + unreported + uncertain + reserved;
  return Number.isSafeInteger(effective)
    ? {
        ...headroom(
          effective,
          monthlyAllowance.requests,
          Math.min(meterUntil, activityUntil),
        ),
        unreported,
        uncertain,
        reserved,
      }
    : { status: "unknown" };
}

/** Qualify current allowance readings for the observed account and scope. */
function allowanceEvidence(evidence: ReviewEvidence, now: number) {
  const snapshot =
    evidence.allowances && decodeStorageSnapshot(evidence.allowances);
  const accountUntil = eligibilityExpiry(
    evidence.account,
    evidence.target,
    now,
  );
  const accountVerified =
    accountUntil > now &&
    (!snapshot ||
      (!accountEligibilityUnverified(snapshot) &&
        (snapshot.ownerEvidenceTarget === undefined ||
          snapshot.ownerEvidenceTarget === evidence.target.tenancy)));
  const meters =
    accountVerified && snapshot ? qualifiedOciAllowances(snapshot, now) : null;
  const pending = snapshot?.provenance?.pending?.overdueAt;
  const pendingUntil = pending ? Date.parse(pending) : Infinity;
  return { snapshot, accountUntil, accountVerified, meters, pendingUntil };
}

/** Apply the same request cutoff, dispatch and reserve accounting to every normal admission. */
function requestHeadroom(
  evidence: ReviewEvidence,
  now: number,
  {
    snapshot,
    meters,
    accountUntil,
    pendingUntil,
  }: ReturnType<typeof allowanceEvidence>,
): RequestHeadroom {
  return meters?.requests?.accountingCutoff
    ? adjustedRequests(
        "used" in meters.requests
          ? meters.requests.used
          : Number(meters.requests.amount),
        meters.requests.accountingCutoff,
        evidence.requests,
        now,
        allowanceDeadline(meters.requests, accountUntil, pendingUntil),
        evidence.externalRequestObservedAt,
      )
    : unavailableMeter(
        snapshot &&
          (snapshot.ownerEvidence?.requests ||
            snapshot.monthly?.requests.reading?.accountingCutoff),
      );
}

/** Combine current retained external evidence, or local fixture evidence, with durable managed activity. */
export function combineRequestActivity(
  source: ReviewEvidence,
  activity: RequestActivity,
): ReviewEvidence {
  const projected = activity.external;
  const base =
    projected === undefined
      ? source.requests
      : projected && {
          periodStart: activity.periodStart,
          observedAt: activity.observedAt,
          dispatches: projected.dispatches,
          activeReserves: projected.activeReserves,
        };
  const coverage = projected?.coverageObservedAt ?? base?.observedAt;
  const observed = Date.parse(base?.observedAt ?? "");
  return {
    ...source,
    ...(coverage === undefined ? {} : { externalRequestObservedAt: coverage }),
    requests:
      base?.periodStart === activity.periodStart &&
      base.dispatches.every(
        ({ dispatchedAt, chargedAt }) =>
          Date.parse(dispatchedAt) <= observed &&
          (chargedAt === null || Date.parse(chargedAt) <= observed),
      )
        ? {
            ...base,
            observedAt: activity.observedAt,
            dispatches: [...base.dispatches, ...activity.dispatches],
            activeReserves: [
              ...base.activeReserves,
              ...activity.activeReserves,
            ],
          }
        : null,
  };
}

/** Evaluate Always Free eligibility and request headroom from the same evidence. */
export function requestAssessment(evidence: ReviewEvidence, now: number) {
  const account = allowanceEvidence(evidence, now);
  return {
    accountVerified: account.accountVerified,
    accountUntil: account.accountUntil,
    requests: requestHeadroom(evidence, now, account),
  };
}

/** Require complete, current request coverage and classified reserves independently of usage-meter availability. */
export function cleanupReserveStatus(evidence: ReviewEvidence, now: number) {
  const activity = evidence.requests;
  if (!activity) return "unknown";
  const coverage = adjustedRequests(
    0,
    usagePeriod(now).periodStart,
    activity,
    now,
    Infinity,
    evidence.externalRequestObservedAt,
  );
  if (
    coverage.status !== "current" ||
    activity.activeReserves.some(
      ({ kind }) => kind !== "cleanup" && kind !== "other",
    )
  )
    return "unknown";
  if (activity.activeReserves.some(({ kind }) => kind === "cleanup"))
    return "active";
  return Math.min(
    Date.parse(coverage.expiresAt),
    Date.parse(usagePeriod(now).periodEnd),
  );
}

/** Allow a normal Verify request only beyond all existing holds. */
export function verificationRequestDeadline(
  evidence: ReviewEvidence,
  now: number,
): number | null {
  const requests = requestHeadroom(
    evidence,
    now,
    allowanceEvidence(evidence, now),
  );
  return requests.status === "current" && requests.remaining >= 1
    ? Date.parse(requests.expiresAt)
    : null;
}

/** Review one name with saved evidence. No operation is saved, authorized, or dispatched. */
export async function reviewBucket(
  name: string,
  reader: BucketReviewReader,
  clock: () => number = Date.now,
  minimumRequests = bucketRequestLimits.operation + bucketRequestLimits.cleanup,
): Promise<BucketPlanReview> {
  if (!isBucketName(name)) throw Error("Invalid bucket name");
  const evidence = await reader.read(name, clock());
  const now = clock();
  const scopeVerified = isStorageTarget(evidence.target);
  const nameSeen =
    scopeVerified && evidence.bucket
      ? deadline(evidence.bucket.observedAt, now)
      : 0;
  const found = nameSeen ? evidence.bucket : null;
  if (found?.kind === "collision") return { kind: "collision", name };
  if (
    found?.kind === "owned" &&
    found.instance.displayName === name &&
    found.instance.region === evidence.target.region
  ) {
    return found.instance.uncertainty === "create-unresolved"
      ? { kind: "history", name, operation: found.instance.operation }
      : { kind: "inventory", name, instance: found.instance };
  }
  const allowances = allowanceEvidence(evidence, now);
  const { snapshot, accountUntil, accountVerified, meters, pendingUntil } =
    allowances;
  const storage = meters?.storage
    ? headroom(
        "usedBytes" in meters.storage
          ? meters.storage.usedBytes
          : Number(meters.storage.amount),
        storageAllowance,
        allowanceDeadline(meters.storage, accountUntil, pendingUntil),
      )
    : unavailableMeter(
        snapshot &&
          (snapshot.ownerEvidence?.storage ||
            snapshot.reading?.accountingCutoff),
      );
  const requests = requestHeadroom(evidence, now, allowances);
  const outbound = meters?.outbound
    ? headroom(
        meters.outbound.used,
        monthlyAllowance.outbound,
        allowanceDeadline(meters.outbound, accountUntil, pendingUntil),
      )
    : unavailableMeter(snapshot?.monthly?.outbound.reading?.accountingCutoff);
  const blockers: BucketReviewBlocker[] = [];
  if (found?.kind !== "available") blockers.push("name-unverified");
  if (!accountVerified) blockers.push("account-unverified");
  if (storage.status !== "current") blockers.push("storage-unverified");
  else if (storage.remaining === 0) blockers.push("storage-exhausted");
  if (requests.status !== "current")
    blockers.push(
      meters?.requests
        ? "request-accounting-unverified"
        : "requests-unverified",
    );
  else if (requests.remaining < minimumRequests)
    blockers.push("requests-insufficient");
  const validUntil =
    blockers.length === 0 &&
    storage.status === "current" &&
    requests.status === "current"
      ? new Date(
          Math.min(
            nameSeen,
            Date.parse(storage.expiresAt),
            Date.parse(requests.expiresAt),
          ),
        ).toISOString()
      : null;
  return {
    kind: "plan",
    name,
    access: "private",
    tier: "Standard",
    limits: bucketRequestLimits,
    reviewedAt: new Date(now).toISOString(),
    ...(found?.kind === "available" && found.refreshId
      ? { nameObservedAt: found.observedAt }
      : {}),
    validUntil,
    accountVerified,
    accountExpiresAt: accountVerified
      ? new Date(accountUntil).toISOString()
      : null,
    storage,
    requests,
    outbound,
    blockers,
  };
}
