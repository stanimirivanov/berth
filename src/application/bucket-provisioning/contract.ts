import type { BucketApproval } from "../../../contracts/bucket-review.ts";
import type { InventoryInstance } from "../../../contracts/inventory.ts";
import type {
  RequestActivity,
  ReviewEvidence,
} from "../bucket-review/contract.ts";
import type { HistoryRead } from "../history/contract.ts";
import type { InventoryReader } from "../inventory/contract.ts";

/** The server-owned Object Storage connection scope. */
export interface BucketScope {
  tenancy: string;
  compartment: string;
  region: string;
  namespace: string;
}

/** Compare all provider fields that select a managed bucket scope. */
export function sameBucketScope(
  left: BucketScope,
  right: BucketScope,
): boolean {
  return (
    left.tenancy === right.tenancy &&
    left.compartment === right.compartment &&
    left.region === right.region &&
    left.namespace === right.namespace
  );
}

/** Bind the name observation to the full bucket scope independently of allowance scope. */
export interface ScopedBucketReviewEvidence extends ReviewEvidence {
  nameTarget: BucketScope & { name: string };
}

/** Read saved name and allowance evidence without issuing provider requests. */
export interface ScopedBucketReviewReader {
  read(name: string, now: number): Promise<ScopedBucketReviewEvidence>;
}

/** Exact target of a single managed instance. The instance is also the ownership marker. */
export interface BucketTarget extends BucketScope {
  name: string;
  instance: string;
}

/** A provider response before matching against the immutable target. */
export interface BucketObservation extends BucketTarget {
  id: string;
  access: string;
  tier: string;
}

/** The create request always uses this fixed Object Storage configuration. */
export const privateStandardBucket = {
  access: "NoPublicAccess",
  tier: "Standard",
} as const;

/** Operations issue only these two single-send requests. */
export interface BucketProvider {
  create(
    target: BucketTarget,
    configuration: typeof privateStandardBucket,
    signal: AbortSignal,
  ): Promise<BucketObservation>;
  get(target: BucketTarget, signal: AbortSignal): Promise<BucketObservation>;
}

/** Original review bound to a unique operation at admission. */
export interface SavedBucketPlan {
  id: string;
  name: string;
  scope: BucketScope;
  reviewedAt: string;
  expiresAt: string;
  executionExpiresAt: string;
  evidence: ScopedBucketReviewEvidence;
  reviewedActivity: RequestActivity;
}

/** A current reading either permits a bounded commit, blocks it, or supersedes the exact plan. */
export type CreationQualification =
  | { kind: "qualified"; deadline: number }
  | { kind: "waiting" | "changed" };

/** Evaluate the currently saved evidence before committing the exact approved write. */
export type QualifyCreation = (
  plan: SavedBucketPlan,
  now: number,
  activity: RequestActivity,
) => Promise<CreationQualification>;

/** One atomic view of the configured tenancy plus its current reservations. */
export interface ProvisioningAdmission {
  now: number;
  activity: RequestActivity;
  existing(
    name: string,
  ): Promise<{ instance: InventoryInstance } | { operation: string } | null>;
  savePlan(plan: SavedBucketPlan): Promise<void>;
  plan(id: string): Promise<SavedBucketPlan | null>;
  approved(id: string): Promise<BucketApproval | null>;
  accept(
    plan: SavedBucketPlan,
    evidenceDeadline: number,
  ): Promise<BucketApproval | null>;
}

/** Temporary authority for this invocation to advance one operation. */
export interface BucketClaim {
  lease: string;
  operation: string;
}

/** One response-independent commitment to a possible provider send. */
export interface BucketReservation {
  id: string;
  action: "create" | "get";
  target: BucketTarget;
  expectedId: string | null;
  remainingMs: number;
}

/** Independent evidence of removal, delivered by a trusted retained-evidence adapter. */
export interface VerifiedBucketRemoval {
  target: BucketTarget;
  providerId: string;
  observedAt: string;
  presence: "verified-absent";
}

/** All authority and evidence survive the lifetime of a hosted invocation. */
export interface ProvisioningStore {
  readonly scope: BucketScope;
  admission<T>(
    project: (view: ProvisioningAdmission) => Promise<T>,
  ): Promise<T>;
  /** Withdraw the selected queued approval only while no create may have been sent. */
  cancel(operation: string): Promise<boolean>;
  claim(delivery: string): Promise<BucketClaim | null>;
  reserve(
    claim: BucketClaim,
    qualifies: QualifyCreation,
  ): Promise<BucketReservation | null>;
  settle(
    claim: BucketClaim,
    request: BucketReservation,
    observation: BucketObservation | null,
  ): Promise<boolean>;
  recordVerifiedRemoval(evidence: VerifiedBucketRemoval): Promise<boolean>;
  history: HistoryRead;
  inventory: InventoryReader;
}
