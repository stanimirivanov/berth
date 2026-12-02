import type { BucketApproval } from "../../../contracts/bucket-review.ts";
import type {
  BucketVerificationResult,
  InventoryInstance,
  VerificationUncertainty,
} from "../../../contracts/inventory.ts";
import { isBucketId } from "../../../contracts/oci-bucket-identity.ts";
import type {
  RequestActivity,
  ReviewEvidence,
} from "../bucket-review/contract.ts";
import type { HistoryRead } from "../history/contract.ts";
import type { InventoryReader } from "../inventory/contract.ts";
import type { RetryContinuation } from "../retry/continuation.ts";
import type { RetrySession, RetryStatus } from "../retry/contract.ts";
import type { BucketTeardownLedger } from "./teardown.ts";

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
  /** Read the allowances used to verify an already identified instance. */
  readVerification?(name: string, now: number): Promise<ReviewEvidence>;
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

/** Match provider evidence against exact retained ownership and the approved configuration. */
export function matchesBucket(
  observation: BucketObservation,
  target: BucketTarget,
  expectedId: string | null,
): boolean {
  return (
    isBucketId(observation?.id) &&
    (expectedId === null || observation.id === expectedId) &&
    sameBucketScope(observation, target) &&
    observation.name === target.name &&
    observation.instance === target.instance &&
    observation.access === privateStandardBucket.access &&
    observation.tier === privateStandardBucket.tier
  );
}

/** Only a trusted synthetic observer can affirm that a specific committed create is terminal. */
export type BucketCheck =
  | { kind: "present"; observation: BucketObservation }
  | { kind: "not-found" | "inconclusive" }
  | { kind: "create-cannot-complete"; dispatch: string };

/** Operations issue single sends and may use an independently bounded reconciliation read. */
export interface BucketProvider {
  /** When supplied, creationDeadline is an absolute performance.now() cutoff in milliseconds for starting a provider write. */
  create(
    target: BucketTarget,
    configuration: typeof privateStandardBucket,
    signal: AbortSignal,
    dispatch: string,
    creationDeadline?: number,
  ): Promise<BucketObservation>;
  get(target: BucketTarget, signal: AbortSignal): Promise<BucketObservation>;
  inspect?(
    target: BucketTarget,
    dispatch: string,
    signal: AbortSignal,
  ): Promise<BucketCheck>;
}

/** A fresh linked approval covers one create and its required verification read. */
export const bucketRetryWriteLimit = 2;

/** Original review bound to a unique operation at admission. */
export interface SavedBucketPlan {
  id: string;
  name: string;
  scope: BucketScope;
  reviewedAt: string;
  expiresAt: string;
  executionStartsAt: string | null;
  executionExpiresAt: string;
  evidence: ScopedBucketReviewEvidence;
  reviewedActivity: RequestActivity;
}

/** A current reading either permits a bounded commit, blocks it, or supersedes the exact plan. */
export type CreationQualification =
  | {
      kind: "qualified";
      deadline: number;
      evidenceKey: string;
      headroom: { storageBytes: number; monthlyRequests: number };
    }
  | { kind: "waiting" | "changed" };

/** Evaluate the currently saved evidence before committing the exact approved write. */
export type QualifyCreation = (
  plan: SavedBucketPlan,
  now: number,
  activity: RequestActivity,
  minimumRequests?: number,
) => Promise<CreationQualification>;

/** One atomic view of the configured tenancy plus its current reservations. */
export interface ProvisioningAdmission {
  setupTargetReady?: boolean;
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
  retry?: string;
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

/** Resource-specific removal already admitted by a trusted evidence adapter. */
export interface VerifiedBucketRemoval {
  target: BucketTarget;
  providerId: string;
  observedAt: string;
  presence: "verified-absent";
}

/** One committed read scoped to the saved bucket and its provider identity. */
export interface BucketVerificationRead {
  id: string;
  target: BucketTarget;
  expectedId: string | null;
  remainingMs: number;
}

/** A trusted read adapter must explicitly attest complete, authoritative scope. */
export type BucketVerificationObservation =
  | {
      kind: "present";
      coverage: "complete" | "incomplete";
      authority: "authoritative" | "unverified";
      observedAt: string;
      observation: BucketObservation;
    }
  | { kind: "inconclusive" | "not-found" };

/** The Verify use case has no provider mutation methods. */
export type BucketVerificationObserver = (
  target: BucketTarget,
  signal: AbortSignal,
) => Promise<BucketVerificationObservation>;

/** The exact accepted identity or the public reason the observation cannot prove presence. */
export type BucketVerificationProof =
  | { kind: "verified-present"; providerId: string; observedAt: string }
  | { kind: VerificationUncertainty };

/** Read saved allowance evidence for one normal request beyond current tenancy commitments. */
export type QualifyBucketVerification = (
  name: string,
  now: number,
  activity: RequestActivity,
) => Promise<number | null>;

/** Reserve and settle evidence for this instance independently of provisioning outcomes. */
export interface BucketVerificationLedger {
  begin(
    instance: string,
    qualifies: QualifyBucketVerification,
  ): Promise<BucketVerificationRead | null>;
  finish(
    read: BucketVerificationRead,
    proof: BucketVerificationProof,
  ): Promise<BucketVerificationResult | null>;
}

/** All authority and evidence survive the lifetime of a hosted invocation. */
export interface ProvisioningStore {
  readonly scope: BucketScope;
  admission<T>(
    project: (view: ProvisioningAdmission) => Promise<T>,
  ): Promise<T>;
  /** Withdraw the selected queued approval only while no create may have been sent. */
  cancel(operation: string): Promise<boolean>;
  claim(
    delivery: string,
    priority?: "reconciliation",
  ): Promise<BucketClaim | null>;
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
  /** Admit a private provider receipt tied to one completed or unresolved teardown attempt. */
  recordOwnerTeardownEvidence(
    evidence: unknown,
  ): Promise<"recorded" | "already-recorded" | "rejected">;
  retry: BucketRetryLedger;
  verification: BucketVerificationLedger;
  teardown: BucketTeardownLedger;
  history: HistoryRead;
  inventory: InventoryReader;
}

/** Outcome from the read boundary. Only admissible evidence may change presence or authorize replay. */
export type BucketRetryProof =
  | BucketCheck
  | { kind: "ownership-conflict" }
  | { kind: "source-mismatch" };

/** A committed reservation used once, with elapsed time subtracted by the caller. */
export interface BucketRetryRead {
  id: string;
  source: string;
  expectedId: string | null;
  target: BucketTarget;
  remainingMs: number;
}

/** Durable managed Retry operations. The original trial uses its retained adapter. */
export interface BucketRetryLedger {
  status(operation: string): Promise<RetryStatus | null>;
  continuation(
    operation: string,
    proposal: string | null,
    session: RetrySession | undefined,
    qualifies: QualifyCreation,
  ): ReturnType<RetryContinuation>;
  begin(
    operation: string,
    session: RetrySession,
  ): Promise<BucketRetryRead | null>;
  finish(
    operation: string,
    read: BucketRetryRead,
    proof: BucketRetryProof,
    qualifies: QualifyCreation,
  ): Promise<RetryStatus | null>;
}
