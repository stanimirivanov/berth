import { isBucketName } from "../../../contracts/bucket-review-path.ts";
import { isOperationId } from "../../../contracts/history-fields.ts";
import {
  type BucketScope,
  type BucketTarget,
  sameBucketScope,
} from "../../application/bucket-provisioning/contract.ts";
import {
  BucketFailure,
  type BucketIntent,
  type BudgetedDispatcher,
} from "./client.ts";

/** Bind an exact managed instance and its saved marker to the configured OCI scope. */
export function managedBucketIntent(
  scope: BucketScope,
  target: BucketTarget,
): BucketIntent {
  if (
    !sameBucketScope(scope, target) ||
    !isBucketName(target.name) ||
    target.name === "." ||
    target.name === ".." ||
    !isOperationId(target.instance)
  )
    throw new BucketFailure("invalid-intent");
  return {
    operation: target.instance,
    marker: target.instance,
    bucket: target.name,
    namespace: scope.namespace,
    compartment: scope.compartment,
    region: scope.region,
  };
}

/** Use a committed caller reservation for at most one SDK request. */
export function oneShotBucketDispatch(signal: AbortSignal): BudgetedDispatcher {
  let used = false;
  return {
    /** Consume the reservation before invoking the SDK. */
    async dispatch(_action, send) {
      signal.throwIfAborted();
      if (used) throw new BucketFailure("budget");
      used = true;
      return send();
    },
  };
}
