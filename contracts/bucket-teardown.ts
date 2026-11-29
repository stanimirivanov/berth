import { bucketRequestLimits } from "./bucket-review.js";
import { isBucketName } from "./bucket-review-path.js";
import {
  type BucketTeardownState,
  isOperationId,
  validTimestamp,
} from "./history-fields.js";

/** Use the existing same-origin owner action session for both explicit steps. */
export const bucketTeardownReviewPath = "/api/inventory/teardown-review";
export const bucketTeardownApprovalPath = "/api/inventory/teardown-approval";

/** The fixed sequence checks identity twice, three inventories, DELETE and absence. */
export const bucketTeardownLimit = 7;
export const bucketTeardownApprovalMs = 2 * 60_000;
export const bucketTeardownExecutionMs = 15 * 60_000;

/** Public exact target and deadlines of a separately authorizable teardown. */
export interface BucketTeardownPlan {
  id: string;
  instance: string;
  provisioning: string;
  name: string;
  namespace: string;
  region: string;
  reviewedAt: string;
  approvalExpiresAt: string;
  executionExpiresAt: string;
  requestLimit: typeof bucketTeardownLimit;
  cleanupRemaining: number;
}

/** The stable public History projection links a teardown and its original instance. */
export interface BucketTeardownHistory {
  provisioning: string;
  instance: string;
  name: string;
  state: BucketTeardownState;
  changedAt: string;
  cleanupRemaining: number;
  removedAt?: string;
  ownerRemovedAt?: string;
}

/** Reject malformed projections before displaying an approval for the selected instance. */
export function decodeBucketTeardownPlan(
  value: unknown,
  instance: string,
): BucketTeardownPlan {
  if (!value || typeof value !== "object")
    throw Error("Invalid teardown review");
  const data = value as Partial<BucketTeardownPlan>;
  if (
    !isOperationId(data.id) ||
    !isOperationId(data.provisioning) ||
    !isOperationId(data.instance) ||
    data.instance !== instance ||
    !isBucketName(data.name) ||
    typeof data.namespace !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(data.namespace) ||
    typeof data.region !== "string" ||
    !/^[a-z]{2}-[a-z]+-[1-9][0-9]?$/.test(data.region) ||
    !validTimestamp(data.reviewedAt) ||
    !validTimestamp(data.approvalExpiresAt) ||
    !validTimestamp(data.executionExpiresAt) ||
    Date.parse(data.approvalExpiresAt) - Date.parse(data.reviewedAt) !==
      bucketTeardownApprovalMs ||
    Date.parse(data.executionExpiresAt) - Date.parse(data.reviewedAt) !==
      bucketTeardownExecutionMs ||
    data.requestLimit !== bucketTeardownLimit ||
    typeof data.cleanupRemaining !== "number" ||
    !Number.isInteger(data.cleanupRemaining) ||
    data.cleanupRemaining < bucketTeardownLimit ||
    data.cleanupRemaining > bucketRequestLimits.cleanup
  )
    throw Error("Invalid teardown review");
  const {
    id,
    provisioning,
    name,
    namespace,
    region,
    reviewedAt,
    approvalExpiresAt,
    executionExpiresAt,
    requestLimit,
    cleanupRemaining,
  } = data;
  return {
    id,
    instance,
    provisioning,
    name,
    namespace,
    region,
    reviewedAt,
    approvalExpiresAt,
    executionExpiresAt,
    requestLimit,
    cleanupRemaining,
  };
}

/** Require one exact opaque revision and reject wildcard or multi-value If-Match selectors. */
export function isTeardownRevision(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[!-~]{1,256}$/.test(value) &&
    value !== "*" &&
    !value.includes(",") &&
    !value.startsWith("W/")
  );
}
