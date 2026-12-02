import {
  bucketRequestLimits,
  decodeBucketCancellation,
} from "../../contracts/bucket-review";
import { bucketTeardownLimit } from "../../contracts/bucket-teardown";
import {
  bucketProvisioningStates,
  bucketTeardownStates,
} from "../../contracts/history-fields";
import { validTimestamp } from "../observation-time";
import { isOperationId } from "../operation-id";
import type { createOwnerSession } from "../owner-access/owner-session";
import type { HistoryActions } from "./history-actions";
import type { HistoryPage, HistoryReader, Operation } from "./history-reader";

/** Deny malformed responses before render; Angular still escapes all text. */
function record(value: unknown): Operation {
  if (!value || typeof value !== "object") {
    throw Error();
  }
  const item = value as Operation;
  if (
    typeof item.operation !== "string" ||
    !isOperationId(item.operation) ||
    item.verdict !== "partial" ||
    (item.kind !== undefined &&
      item.kind !== "bucket-provisioning" &&
      item.kind !== "bucket-teardown") ||
    !["active", "needs-reconciliation", "succeeded", "failed"].includes(
      item.outcome,
    ) ||
    ![null, "bucket", "object", "observe", "cleanup"].includes(item.phase) ||
    (item.bucketVerifiedAt !== undefined &&
      (item.kind !== "bucket-provisioning" ||
        !validTimestamp(item.bucketVerifiedAt))) ||
    !validTimestamp(item.startedAt) ||
    !validTimestamp(item.expiresAt) ||
    (item.scheduledStartAt !== undefined &&
      (item.kind !== "bucket-provisioning" ||
        !validTimestamp(item.scheduledStartAt) ||
        Date.parse(item.scheduledStartAt) <= Date.parse(item.startedAt) ||
        Date.parse(item.scheduledStartAt) >= Date.parse(item.expiresAt))) ||
    [item.pendingUpload, item.cleanupRequested, item.objectRemoved].some(
      (flag) => typeof flag !== "boolean",
    )
  ) {
    throw Error();
  }
  if (item.provisioning !== undefined) {
    if (
      item.kind !== "bucket-provisioning" ||
      !item.provisioning ||
      !bucketProvisioningStates.includes(item.provisioning.state) ||
      !validTimestamp(item.provisioning.changedAt)
    ) {
      throw Error();
    }
    const { state } = item.provisioning;
    if (
      item.outcome !==
      (state === "queued" || state === "waiting" ? "active" : "failed")
    ) {
      throw Error();
    }
  }
  const teardown = item.teardown;
  if (item.kind === "bucket-teardown") {
    if (
      !teardown ||
      !isOperationId(teardown.provisioning) ||
      !isOperationId(teardown.instance) ||
      typeof teardown.name !== "string" ||
      !bucketTeardownStates.includes(teardown.state) ||
      !validTimestamp(teardown.changedAt) ||
      !Number.isSafeInteger(teardown.cleanupRemaining) ||
      teardown.cleanupRemaining < 0 ||
      teardown.cleanupRemaining > bucketRequestLimits.cleanup ||
      (teardown.removedAt !== undefined &&
        !validTimestamp(teardown.removedAt)) ||
      (teardown.ownerRemovedAt !== undefined &&
        !validTimestamp(teardown.ownerRemovedAt)) ||
      item.budgets?.cleanup?.limit !== bucketTeardownLimit ||
      item.budgets?.normal?.limit !== 0
    ) {
      throw Error();
    }
  } else if (teardown !== undefined) {
    throw Error();
  }
  for (const key of ["normal", "cleanup", "monitoring", "neon"] as const) {
    const meter = item.budgets?.[key];
    if (item.kind !== undefined && (key === "monitoring" || key === "neon")) {
      if (meter !== undefined) {
        throw Error();
      }
      continue;
    }
    if (
      !meter ||
      !Number.isSafeInteger(meter.used) ||
      !Number.isSafeInteger(meter.limit) ||
      meter.used < 0 ||
      meter.limit <
        (item.kind === "bucket-teardown" && key === "normal" ? 0 : 1) ||
      meter.used > meter.limit
    ) {
      throw Error();
    }
  }
  if (
    !item.unresolved ||
    [item.unresolved.requests, item.unresolved.mutations].some(
      (count) => !Number.isSafeInteger(count) || count < 0,
    ) ||
    item.unresolved.mutations > item.unresolved.requests
  ) {
    throw Error();
  }
  return item;
}

/** Decode an opaque page cursor and each item before handing them to the store. */
function page(value: unknown): HistoryPage {
  if (!value || typeof value !== "object") {
    throw Error();
  }
  const { items, next } = value as { items?: unknown; next?: unknown };
  if (
    !Array.isArray(items) ||
    items.length > 50 ||
    !(next === null || (typeof next === "string" && isOperationId(next)))
  ) {
    throw Error();
  }
  return { items: items.map(record), next };
}

/** Translate History reads into same-origin requests and checked responses. */
export function createHistoryReader(
  owner: Pick<ReturnType<typeof createOwnerSession>, "read">,
): HistoryReader {
  return {
    list(before, isCurrent) {
      const query = before ? `?before=${encodeURIComponent(before)}` : "";
      return owner.read(`/api/history${query}`, page, isCurrent);
    },
    detail(operation, isCurrent) {
      return owner.read(
        `/api/history/${operation}`,
        (body) => {
          const selected = record(body);
          if (selected.operation !== operation) {
            throw Error();
          }
          return selected;
        },
        isCurrent,
      );
    },
  };
}

/** Decode cancellation acknowledgements on the owner session's fixed action path. */
export function createHistoryActions(
  owner: Pick<ReturnType<typeof createOwnerSession>, "cancelBucket">,
): HistoryActions {
  return {
    cancelProvisioning(operation, isCurrent) {
      return owner.cancelBucket(operation, decodeBucketCancellation, isCurrent);
    },
  };
}
