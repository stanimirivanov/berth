import { isOperationId, validTimestamp } from "./history-fields.js";
import {
  decodeInventoryInstance,
  type InventoryInstance,
} from "./inventory.js";

/** Fixed read-only endpoint used by the local review preview. */
export const bucketReviewPath = "/api/inventory/bucket-review";

/** The existing Berth ceilings cover verification and retries and protect the cleanup reserve. */
export const bucketRequestLimits = { operation: 160, cleanup: 40 } as const;

/** OCI bucket names are case-sensitive and accept only these ASCII characters. */
export function isBucketName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 256 &&
    !/[^A-Za-z0-9._-]/.test(value)
  );
}

/** The route admits exactly one OCI name, including names that are dot-only. */
export function readBucketReviewName(url: URL): string | null {
  if (url.pathname !== bucketReviewPath || url.search.length > 262) return null;
  const name = url.searchParams.get("name");
  return url.searchParams.size === 1 && isBucketName(name) ? name : null;
}

/** Differentiate an expired observation from the absence of usable evidence. */
export type UnknownHeadroom = { status: "stale" | "unknown" };

/** Quantities use the saved M04 units. A known reading never supplies negative headroom. */
export type KnownHeadroom = {
  status: "current";
  used: number;
  remaining: number;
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
      validUntil: string | null;
      accountVerified: boolean;
      storage: Headroom;
      requests: RequestHeadroom;
      outbound: Headroom;
      blockers: BucketReviewBlocker[];
    }
  | { kind: "collision"; name: string }
  | { kind: "inventory"; name: string; instance: InventoryInstance }
  | { kind: "history"; name: string; operation: string };

/** Require an ordinary object and return a fixed error for malformed wire data. */
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid bucket review");
  return value as Record<string, unknown>;
}

/** Meter quantities are nonnegative safe integers in their canonical units. */
function quantity(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Project known quantities or one of the distinct unavailable evidence states. */
function headroom(value: unknown): Headroom {
  const { status, used, remaining } = record(value);
  if (status === "current" && quantity(used) && quantity(remaining))
    return { status, used, remaining };
  if (status === "stale" || status === "unknown") return { status };
  throw Error("Invalid bucket headroom");
}

/** Decode the customer-visible breakdown only when effective headroom is established. */
function requestHeadroom(value: unknown): RequestHeadroom {
  const meter = headroom(value);
  if (meter.status !== "current") return meter;
  const { unreported, uncertain, reserved } = record(value);
  if (quantity(unreported) && quantity(uncertain) && quantity(reserved))
    return { ...meter, unreported, uncertain, reserved };
  throw Error("Invalid request adjustments");
}

/** Accept only a named result matching the exact review request and fixed execution bounds. */
export function decodeBucketReview(
  value: unknown,
  requestedName: string,
): BucketPlanReview {
  const { kind, name, instance, operation, ...plan } = record(value);
  if (!isBucketName(name) || name !== requestedName)
    throw Error("Invalid bucket review target");
  if (kind === "collision") return { kind, name };
  if (kind === "history" && isOperationId(operation))
    return { kind, name, operation };
  if (kind === "inventory") {
    const owned = decodeInventoryInstance(instance);
    if (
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
    validUntil,
    accountVerified,
    storage,
    requests,
    outbound,
    blockers,
  } = plan;
  if (
    kind !== "plan" ||
    access !== "private" ||
    tier !== "Standard" ||
    !validTimestamp(reviewedAt) ||
    (validUntil !== null &&
      (!validTimestamp(validUntil) ||
        Date.parse(validUntil) <= Date.parse(reviewedAt))) ||
    typeof accountVerified !== "boolean" ||
    !Array.isArray(blockers) ||
    blockers.length > bucketReviewBlockers.length ||
    !blockers.every((entry: unknown): entry is BucketReviewBlocker =>
      bucketReviewBlockers.some((code) => code === entry),
    ) ||
    (blockers.length === 0 && (validUntil === null || !accountVerified))
  )
    throw Error("Invalid bucket plan");
  const execution = record(limits);
  if (
    execution.operation !== bucketRequestLimits.operation ||
    execution.cleanup !== bucketRequestLimits.cleanup
  )
    throw Error("Invalid bucket request limits");
  return {
    kind,
    name,
    access,
    tier,
    limits: bucketRequestLimits,
    reviewedAt,
    validUntil,
    accountVerified,
    storage: headroom(storage),
    requests: requestHeadroom(requests),
    outbound: headroom(outbound),
    blockers,
  };
}
