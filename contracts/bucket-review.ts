import { isBucketName, isExecutionStart } from "./bucket-review-path.js";
import { isOperationId, validTimestamp } from "./history-fields.js";
import {
  decodeInventoryInstance,
  type InventoryInstance,
} from "./inventory.js";
import {
  accountEligibilityAge,
  monthlyAllowance,
  storageAllowance,
} from "./oci-storage.js";

/** The existing Berth ceilings cover verification and retries and protect the cleanup reserve. */
export const bucketRequestLimits = { operation: 160, cleanup: 40 } as const;

/** Maximum time from a managed bucket review until its authorized execution ends. */
export const bucketExecutionWindowMs = 15 * 60 * 1000;

/** Complete provider name evidence is current for fifteen minutes. */
export const bucketNameEvidenceAgeMs = 15 * 60_000;

/** Differentiate an expired observation from the absence of usable evidence. */
export type UnknownHeadroom = { status: "stale" | "unknown" };

/** A qualified reading has clamped headroom in M04 units and an independent evidence deadline. */
export type KnownHeadroom = {
  status: "current";
  used: number;
  remaining: number;
  expiresAt: string;
};

/** Storage uses decimal bytes and outbound transfer uses thousandths of a provider GB. */
export type Headroom = UnknownHeadroom | KnownHeadroom;

/** Request headroom includes post-cutoff charges, uncertain dispatches and still-unused holds. */
export type RequestHeadroom =
  | UnknownHeadroom
  | (KnownHeadroom & {
      unreported: number;
      uncertain: number;
      reserved: number;
    });

/** Fixed review diagnostics are independent of provider exception text. */
export const bucketReviewBlockers = [
  "name-unverified",
  "account-unverified",
  "storage-unverified",
  "storage-exhausted",
  "requests-unverified",
  "request-accounting-unverified",
  "requests-insufficient",
  "setup-target-unready",
  "execution-start-unavailable",
] as const;

/** Each code indicates why the review cannot support a later approval. */
export type BucketReviewBlocker = (typeof bucketReviewBlockers)[number];

/** One point-in-time review against the fixed private Standard configuration. */
export type BucketPlanReview =
  | {
      kind: "plan";
      name: string;
      access: "private";
      tier: "Standard";
      limits: typeof bucketRequestLimits;
      reviewedAt: string;
      nameObservedAt?: string;
      validUntil: string | null;
      approval?: BucketApprovalOffer;
      accountVerified: boolean;
      accountExpiresAt: string | null;
      storage: Headroom;
      requests: RequestHeadroom;
      outbound: Headroom;
      blockers: BucketReviewBlocker[];
    }
  | { kind: "collision"; name: string }
  | { kind: "inventory"; name: string; instance: InventoryInstance }
  | { kind: "history"; name: string; operation: string };

/** Exact review and server-owned scope that the owner can approve. */
export interface BucketApprovalOffer {
  id: string;
  namespace: string;
  region: string;
  compartment: string;
  executionStartsAt?: string;
  executionExpiresAt: string;
}

/** A durable receipt to the operation recorded for an approved review. */
export interface BucketApproval {
  kind: "approved";
  operation: string;
}

/** Decode the only results a protected approval action may display. */
export function decodeBucketApproval(
  value: unknown,
): BucketApproval | { kind: "rejected" } {
  const data = record(value);
  if (
    data.kind === "approved" &&
    hasFields(data, "kind", "operation") &&
    isOperationId(data.operation)
  ) {
    return { kind: data.kind, operation: data.operation };
  }
  if (data.kind === "rejected" && hasFields(data, "kind")) {
    return { kind: data.kind };
  }
  throw Error("Invalid bucket approval");
}

/** Decode fixed cancellation results without retaining unrelated response fields. */
export function decodeBucketCancellation(value: unknown): {
  kind: "cancelled" | "rejected";
} {
  const data = record(value);
  if (
    hasFields(data, "kind") &&
    (data.kind === "cancelled" || data.kind === "rejected")
  ) {
    return { kind: data.kind };
  }
  throw Error("Invalid bucket cancellation result");
}

/** Validate the optional action offer without changing review-only responses. */
function approvalOffer(
  value: unknown,
  reviewedAt: number,
  validUntil: string | null,
  requestedStart: string | undefined,
): BucketApprovalOffer {
  const data = record(value);
  const {
    id,
    namespace,
    region,
    compartment,
    executionStartsAt,
    executionExpiresAt,
  } = data;
  if (
    !hasFields(
      data,
      "id",
      "namespace",
      "region",
      "compartment",
      "executionExpiresAt",
      ...(requestedStart === undefined ? [] : ["executionStartsAt"]),
    ) ||
    !validTimestamp(executionExpiresAt) ||
    Date.parse(executionExpiresAt) !== reviewedAt + bucketExecutionWindowMs ||
    !isOperationId(id) ||
    typeof namespace !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(namespace) ||
    typeof region !== "string" ||
    !/^[a-z]{2}-[a-z]+-[1-9][0-9]?$/.test(region) ||
    typeof compartment !== "string" ||
    !/^ocid1\.compartment\.oc1\.\.[a-z0-9]{8,}$/.test(compartment) ||
    validUntil === null ||
    executionStartsAt !== requestedStart ||
    (executionStartsAt !== undefined &&
      (!isExecutionStart(executionStartsAt) ||
        executionStartsAt !== validUntil ||
        Date.parse(executionStartsAt) <= reviewedAt ||
        Date.parse(executionStartsAt) >= Date.parse(executionExpiresAt)))
  ) {
    throw Error("Invalid bucket approval offer");
  }
  return {
    id,
    namespace,
    region,
    compartment,
    executionExpiresAt,
    ...(executionStartsAt === undefined ? {} : { executionStartsAt }),
  };
}

/** Require an ordinary object and return a fixed error for malformed wire data. */
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid bucket review");
  return value as Record<string, unknown>;
}

/** Require every field for this result shape and reject unrelated wire data. */
function hasFields(value: Record<string, unknown>, ...fields: string[]) {
  return (
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

/** Meter quantities are nonnegative safe integers in their canonical units. */
function quantity(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Accept current evidence only within its account qualification and fixed allowance. */
function headroom(
  meter: Record<string, unknown>,
  allowance: number,
  reviewedAt: number,
  accountExpiresAt: number | null,
  ...adjustments: string[]
): Headroom {
  const { status, used, remaining, expiresAt } = meter;
  if (
    status === "current" &&
    hasFields(
      meter,
      "status",
      "used",
      "remaining",
      "expiresAt",
      ...adjustments,
    ) &&
    quantity(used) &&
    remaining === Math.max(0, allowance - used) &&
    validTimestamp(expiresAt) &&
    Date.parse(expiresAt) > reviewedAt &&
    accountExpiresAt !== null &&
    Date.parse(expiresAt) <= accountExpiresAt
  )
    return { status, used, remaining, expiresAt };
  if (
    (status === "stale" || status === "unknown") &&
    hasFields(meter, "status")
  )
    return { status };
  throw Error("Invalid bucket headroom");
}

/** An effective request count must cover every declared adjustment. */
function requestHeadroom(
  value: unknown,
  reviewedAt: number,
  accountExpiresAt: number | null,
): RequestHeadroom {
  const data = record(value);
  const meter = headroom(
    data,
    monthlyAllowance.requests,
    reviewedAt,
    accountExpiresAt,
    "unreported",
    "uncertain",
    "reserved",
  );
  if (meter.status !== "current") return meter;
  const { unreported, uncertain, reserved } = data;
  if (
    quantity(unreported) &&
    quantity(uncertain) &&
    quantity(reserved) &&
    unreported + uncertain + reserved <= meter.used
  )
    return { ...meter, unreported, uncertain, reserved };
  throw Error("Invalid request adjustments");
}

/** Each verifiable blocker must match the reported evidence exactly once. */
function consistentBlockers(
  blockers: BucketReviewBlocker[],
  accountVerified: boolean,
  storage: Headroom,
  requests: RequestHeadroom,
): boolean {
  const expected: BucketReviewBlocker[] = [];
  if (blockers.includes("name-unverified")) expected.push("name-unverified");
  if (!accountVerified) expected.push("account-unverified");
  if (storage.status !== "current") expected.push("storage-unverified");
  else if (storage.remaining === 0) expected.push("storage-exhausted");
  if (requests.status !== "current")
    expected.push(
      accountVerified &&
        requests.status === "unknown" &&
        blockers.includes("request-accounting-unverified")
        ? "request-accounting-unverified"
        : "requests-unverified",
    );
  else if (
    requests.remaining <
    bucketRequestLimits.operation + bucketRequestLimits.cleanup
  )
    expected.push("requests-insufficient");
  if (blockers.includes("setup-target-unready"))
    expected.push("setup-target-unready");
  if (expected.length === 0 && blockers.includes("execution-start-unavailable"))
    expected.push("execution-start-unavailable");
  return (
    blockers.length === expected.length &&
    expected.every((blocker) => blockers.includes(blocker))
  );
}

/** Accept only a named result matching the exact review request and qualified evidence. */
export function decodeBucketReview(
  value: unknown,
  requestedName: string,
  requestedStart?: string,
): BucketPlanReview {
  const data = record(value);
  const { kind, name, instance, operation } = data;
  if (!isBucketName(name) || name !== requestedName)
    throw Error("Invalid bucket review target");
  if (kind === "collision" && hasFields(data, "kind", "name"))
    return { kind, name };
  if (
    kind === "history" &&
    hasFields(data, "kind", "name", "operation") &&
    isOperationId(operation)
  )
    return { kind, name, operation };
  if (kind === "inventory" && hasFields(data, "kind", "name", "instance")) {
    const row = record(instance);
    const owned = decodeInventoryInstance(row);
    if (
      hasFields(row, ...Object.keys(owned)) &&
      owned.displayName === name &&
      (owned.presence === "verified-present" ||
        owned.uncertainty === "delete-unresolved")
    )
      return { kind, name, instance: owned };
  }
  const {
    access,
    tier,
    limits,
    reviewedAt,
    nameObservedAt,
    validUntil,
    accountVerified,
    accountExpiresAt,
    blockers: rawBlockers,
  } = data;
  if (
    kind !== "plan" ||
    !hasFields(
      data,
      "kind",
      "name",
      "access",
      "tier",
      "limits",
      "reviewedAt",
      "validUntil",
      "accountVerified",
      "accountExpiresAt",
      "storage",
      "requests",
      "outbound",
      "blockers",
      ...(Object.hasOwn(data, "approval") ? ["approval"] : []),
      ...(Object.hasOwn(data, "nameObservedAt") ? ["nameObservedAt"] : []),
    ) ||
    access !== "private" ||
    tier !== "Standard" ||
    !validTimestamp(reviewedAt) ||
    typeof accountVerified !== "boolean" ||
    (accountExpiresAt !== null && !validTimestamp(accountExpiresAt)) ||
    accountVerified !== (accountExpiresAt !== null) ||
    !Array.isArray(rawBlockers) ||
    rawBlockers.length > bucketReviewBlockers.length
  )
    throw Error("Invalid bucket plan");
  const blockers: unknown[] = Array.from(rawBlockers);
  if (
    !blockers.every((entry): entry is BucketReviewBlocker =>
      bucketReviewBlockers.some((code) => code === entry),
    )
  )
    throw Error("Invalid bucket blockers");
  const reviewed = Date.parse(reviewedAt);
  if (
    nameObservedAt !== undefined &&
    (!validTimestamp(nameObservedAt) ||
      blockers.includes("name-unverified") ||
      Date.parse(nameObservedAt) > reviewed ||
      Date.parse(nameObservedAt) + bucketNameEvidenceAgeMs <= reviewed)
  )
    throw Error("Invalid bucket name observation");
  const accountDeadline =
    typeof accountExpiresAt === "string" ? Date.parse(accountExpiresAt) : null;
  if (
    accountDeadline !== null &&
    (accountDeadline <= reviewed ||
      accountDeadline > reviewed + accountEligibilityAge)
  )
    throw Error("Invalid bucket account evidence");

  const execution = record(limits);
  if (
    !hasFields(execution, "operation", "cleanup") ||
    execution.operation !== bucketRequestLimits.operation ||
    execution.cleanup !== bucketRequestLimits.cleanup
  )
    throw Error("Invalid bucket request limits");

  const storage = headroom(
    record(data.storage),
    storageAllowance,
    reviewed,
    accountDeadline,
  );
  const requests = requestHeadroom(data.requests, reviewed, accountDeadline);
  const outbound = headroom(
    record(data.outbound),
    monthlyAllowance.outbound,
    reviewed,
    accountDeadline,
  );
  if (!consistentBlockers(blockers, accountVerified, storage, requests))
    throw Error("Invalid bucket blockers");
  if (
    (validUntil === null) !== blockers.length > 0 ||
    (validUntil !== null &&
      (!validTimestamp(validUntil) ||
        Date.parse(validUntil) <= reviewed ||
        storage.status !== "current" ||
        requests.status !== "current" ||
        Date.parse(validUntil) >
          Math.min(
            Date.parse(storage.expiresAt),
            Date.parse(requests.expiresAt),
            nameObservedAt === undefined
              ? Infinity
              : Date.parse(nameObservedAt) + bucketNameEvidenceAgeMs,
          )))
  )
    throw Error("Invalid bucket review eligibility");
  if (
    requestedStart === undefined &&
    blockers.includes("execution-start-unavailable")
  )
    throw Error("Unexpected bucket execution start");
  const approval =
    Object.hasOwn(data, "approval") &&
    approvalOffer(data.approval, reviewed, validUntil, requestedStart);
  if (requestedStart !== undefined && validUntil !== null && !approval)
    throw Error("Missing scheduled bucket approval");
  return {
    ...(approval ? { approval } : {}),
    ...(nameObservedAt !== undefined ? { nameObservedAt } : {}),
    kind,
    name,
    access,
    tier,
    limits: bucketRequestLimits,
    reviewedAt,
    validUntil,
    accountVerified,
    accountExpiresAt,
    storage,
    requests,
    outbound,
    blockers,
  };
}
