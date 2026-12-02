import { createHash, randomUUID } from "node:crypto";
import {
  type BucketPlanReview,
  bucketExecutionWindowMs,
} from "../../../contracts/bucket-review.ts";
import {
  decodeStorageSnapshot,
  qualifiedOciAllowances,
} from "../../../contracts/oci-storage.ts";
import type { RequestActivity } from "../bucket-review/contract.ts";
import {
  combineRequestActivity,
  reviewBucket,
  verificationRequestDeadline,
} from "../bucket-review/review.ts";
import { isStorageTarget } from "../oci-storage/contract.ts";
import {
  type BucketScope,
  type ProvisioningStore,
  type QualifyBucketVerification,
  type QualifyCreation,
  type ScopedBucketReviewEvidence,
  type ScopedBucketReviewReader,
  sameBucketScope,
} from "./contract.ts";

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

  /** Reuse the ordinary allowance and name gate with the current shared request ledger. */
  function evaluate(
    name: string,
    evidence: ScopedBucketReviewEvidence,
    activity: RequestActivity,
    now: number,
    minimumRequests?: number,
  ) {
    return reviewBucket(
      name,
      { read: async () => combineRequestActivity(evidence, activity) },
      () => now,
      minimumRequests,
    );
  }

  /** Only current saved evidence can grant a dispatch. Scheduled delivery handles read and validation failures. */
  const qualifies: QualifyCreation = async (
    plan,
    now,
    activity,
    minimumRequests,
  ) => {
    if (!sameBucketScope(plan.scope, scope)) return { kind: "changed" };
    const current = await evidenceReader.read(plan.name, now);
    if (!matchesEvidence(plan.name, current)) return { kind: "changed" };
    const review = await evaluate(
      plan.name,
      current,
      activity,
      now,
      minimumRequests,
    );
    if (review.kind !== "plan") return { kind: "changed" };
    if (
      review.validUntil === null ||
      review.storage.status !== "current" ||
      review.requests.status !== "current" ||
      !current.allowances
    )
      return { kind: "waiting" };
    const meters = qualifiedOciAllowances(
      decodeStorageSnapshot(current.allowances),
      now,
    );
    const headroom = {
      storageBytes: review.storage.remaining,
      monthlyRequests: review.requests.remaining,
    };
    const evidenceKey = createHash("sha256")
      .update(
        JSON.stringify([
          plan.scope,
          plan.name,
          review.access,
          review.tier,
          review.limits.cleanup,
          current.bucket?.refreshId ?? current.bucket?.observedAt,
          review.accountExpiresAt,
          meters.storage,
          meters.requests,
          headroom,
          review.requests.unreported,
          review.requests.uncertain,
          review.requests.reserved,
          minimumRequests,
        ]),
      )
      .digest("hex");
    return {
      kind: "qualified",
      deadline: Date.parse(review.validUntil),
      evidenceKey,
      headroom,
    };
  };

  /** Verify uses current tenancy request evidence for an instance already selected by the ledger. */
  const qualifiesVerification: QualifyBucketVerification = async (
    name,
    now,
    activity,
  ) => {
    const source = evidenceReader.readVerification
      ? await evidenceReader.readVerification(name, now)
      : await evidenceReader.read(name, now);
    if (
      source.target.tenancy !== scope.tenancy ||
      source.target.region !== scope.region
    )
      return null;
    return verificationRequestDeadline(
      combineRequestActivity(source, activity),
      now,
    );
  };

  return {
    qualifies,
    qualifiesVerification,
    /** Keep known managed names linked to the original instance or its unresolved operation. */
    review(name: string, startsAt?: string): Promise<BucketPlanReview> {
      return store.admission(async (view) => {
        const existing = await view.existing(name);
        if (existing && "instance" in existing)
          return { kind: "inventory", name, instance: existing.instance };
        if (existing)
          return { kind: "history", name, operation: existing.operation };
        const evidence = await read(name, view.now);
        const review = await evaluate(
          name,
          name === "." || name === ".."
            ? { ...evidence, bucket: null }
            : evidence,
          view.activity,
          view.now,
        );
        if (review.kind !== "plan") return review;
        if (view.setupTargetReady === false)
          return {
            ...review,
            validUntil: null,
            blockers: [...review.blockers, "setup-target-unready"],
          };
        if (review.validUntil === null) return review;
        const executionEnd = view.now + bucketExecutionWindowMs;
        const start = startsAt === undefined ? null : Date.parse(startsAt);
        if (
          start !== null &&
          !(
            view.now < start &&
            start < Math.min(executionEnd, Date.parse(review.validUntil))
          )
        )
          return {
            ...review,
            validUntil: null,
            blockers: ["execution-start-unavailable"],
          };
        const id = randomUUID();
        const approvalDeadline = startsAt ?? review.validUntil;
        const executionExpiresAt = new Date(executionEnd).toISOString();
        await view.savePlan({
          id,
          name,
          scope,
          reviewedAt: review.reviewedAt,
          expiresAt: approvalDeadline,
          executionStartsAt: startsAt ?? null,
          executionExpiresAt,
          evidence,
          reviewedActivity: {
            periodStart: view.activity.periodStart,
            observedAt: view.activity.observedAt,
            dispatches: view.activity.dispatches,
            activeReserves: view.activity.activeReserves,
          },
        });
        return {
          ...review,
          validUntil: approvalDeadline,
          approval: {
            id,
            namespace: scope.namespace,
            region: scope.region,
            compartment: scope.compartment,
            ...(startsAt === undefined ? {} : { executionStartsAt: startsAt }),
            executionExpiresAt,
          },
        };
      });
    },

    /** Replay the original receipt or atomically requalify and admit the exact saved plan. */
    approve(id: string) {
      return store.admission(async (view) => {
        const receipt = await view.approved(id);
        if (receipt) return receipt;
        if (view.setupTargetReady === false) return null;
        const plan = await view.plan(id);
        if (!plan || (await view.existing(plan.name))) return null;
        if (
          !sameBucketScope(plan.scope, scope) ||
          !matchesEvidence(plan.name, plan.evidence) ||
          Date.parse(plan.expiresAt) <= view.now ||
          Date.parse(plan.executionExpiresAt) <= view.now
        )
          return null;
        const original = await evaluate(
          plan.name,
          plan.evidence,
          view.activity,
          view.now,
        );
        if (original.kind !== "plan" || original.validUntil === null)
          return null;
        const current = await evaluate(
          plan.name,
          await read(plan.name, view.now),
          view.activity,
          view.now,
        );
        if (current.kind !== "plan" || current.validUntil === null) return null;
        return view.accept(
          plan,
          Math.min(
            Date.parse(original.validUntil),
            Date.parse(current.validUntil),
          ),
        );
      });
    },
  };
}
