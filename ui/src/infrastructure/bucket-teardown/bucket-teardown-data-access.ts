import { decodeBucketApproval } from "../../../contracts/bucket-review";
import { decodeBucketTeardownPlan } from "../../../contracts/bucket-teardown";
import type { createOwnerSession } from "../../owner-access/owner-session";
import type { InventoryInstance } from "../inventory-model";

/** Verify the exact selected row before displaying provider scope or approval authority. */
export function readTeardownReview(
  owner: ReturnType<typeof createOwnerSession>,
  row: InventoryInstance,
  isCurrent: () => boolean,
) {
  return owner.reviewTeardown(
    row.instance,
    (body) => {
      if (
        body &&
        typeof body === "object" &&
        "kind" in body &&
        body.kind === "rejected"
      ) {
        return null;
      }
      const plan = decodeBucketTeardownPlan(body, row.instance);
      if (
        plan.name !== row.displayName ||
        plan.namespace !== row.namespace ||
        plan.region !== row.region
      ) {
        throw Error("Teardown target changed");
      }
      return plan;
    },
    isCurrent,
  );
}

/** Submit only the plan ID through the owner action session. */
export function approveTeardownPlan(
  owner: ReturnType<typeof createOwnerSession>,
  id: string,
  isCurrent: () => boolean,
) {
  return owner.approveTeardown(id, decodeBucketApproval, isCurrent);
}
