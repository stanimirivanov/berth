import { randomUUID } from "node:crypto";
import type { BucketPlanReview } from "../../../contracts/bucket-review.ts";
import type {
  RequestActivity,
  ReviewEvidence,
} from "../bucket-review/contract.ts";
import { reviewBucket } from "../bucket-review/review.ts";
import { isStorageTarget } from "../oci-storage/contract.ts";
import {
  type BucketScope,
  type ProvisioningStore,
  type SavedBucketPlan,
  type ScopedBucketReviewEvidence,
  type ScopedBucketReviewReader,
  sameBucketScope,
} from "./contract.ts";

/** Combine the saved external accounting view with all durable managed-operation activity. */
function withLedger(
  source: ReviewEvidence,
  activity: RequestActivity,
): ReviewEvidence {
  const base = source.requests;
  const observed = Date.parse(base?.observedAt ?? "");
  return {
    ...source,
    ...(base ? { externalRequestObservedAt: base.observedAt } : {}),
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

/** Add approval to the existing review projection only when the exact plan is eligible. */
export function bucketProvisioning(
  scope: BucketScope,
  evidenceReader: ScopedBucketReviewReader,
  store: ProvisioningStore,
) {
  if (
    !sameBucketScope(scope, store.scope) ||
    !isStorageTarget(scope) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(scope.namespace) ||
    !/^ocid1\.compartment\.oc1\.\.[a-z0-9]{8,}$/.test(scope.compartment)
  )
    throw Error("Invalid managed bucket scope");

  /** Check the name proof and account evidence against the same configured connection. */
  function matchesEvidence(name: string, source: ScopedBucketReviewEvidence) {
    return (
      source.target.tenancy === scope.tenancy &&
      source.target.region === scope.region &&
      source.nameTarget?.name === name &&
      sameBucketScope(source.nameTarget, scope) &&
      (source.bucket?.kind !== "owned" ||
        source.bucket.instance.namespace === scope.namespace)
    );
  }

  /** Fail closed if the reader supplies a name proof for another provider target. */
  async function read(name: string, now: number) {
    const source = await evidenceReader.read(name, now);
    if (!matchesEvidence(name, source))
      throw Error("Unexpected bucket review target");
    return source;
  }

  /** Requalify original and current evidence at the admission or dispatch gate. */
  async function qualifies(
    plan: SavedBucketPlan,
    now: number,
    activity: RequestActivity,
  ) {
    let expiresAt = Date.parse(plan.expiresAt);
    if (
      expiresAt <= now ||
      !sameBucketScope(plan.scope, scope) ||
      !matchesEvidence(plan.name, plan.evidence)
    )
      return null;
    const current = await read(plan.name, now);
    for (const evidence of [plan.evidence, current]) {
      const review = await reviewBucket(
        plan.name,
        {
          read: async () => withLedger(evidence, activity),
        },
        () => now,
      );
      if (review.kind !== "plan" || review.validUntil === null) return null;
      expiresAt = Math.min(expiresAt, Date.parse(review.validUntil));
    }
    return expiresAt;
  }

  return {
    qualifies,
    /** Keep known managed names linked to the original instance or its unresolved operation. */
    review(name: string): Promise<BucketPlanReview> {
      return store.admission(async (view) => {
        const existing = await view.existing(name);
        if (existing && "instance" in existing)
          return { kind: "inventory", name, instance: existing.instance };
        if (existing)
          return { kind: "history", name, operation: existing.operation };
        const evidence = await read(name, view.now);
        const review = await reviewBucket(
          name,
          {
            read: async () =>
              withLedger(
                name === "." || name === ".."
                  ? { ...evidence, bucket: null }
                  : evidence,
                view.activity,
              ),
          },
          () => view.now,
        );
        if (review.kind !== "plan" || review.validUntil === null) return review;
        const id = randomUUID();
        await view.savePlan({
          id,
          name,
          scope,
          reviewedAt: review.reviewedAt,
          expiresAt: review.validUntil,
          evidence,
          reviewedActivity: view.activity,
        });
        return {
          ...review,
          approval: { id, namespace: scope.namespace, region: scope.region },
        };
      });
    },

    /** Replay the original receipt or atomically requalify and admit the exact saved plan. */
    approve(id: string) {
      return store.admission(async (view) => {
        const receipt = await view.approved(id);
        if (receipt) return receipt;
        const plan = await view.plan(id);
        if (!plan || (await view.existing(plan.name))) return null;
        const evidenceDeadline = await qualifies(plan, view.now, view.activity);
        return evidenceDeadline === null
          ? null
          : view.accept(plan, evidenceDeadline);
      });
    },
  };
}
