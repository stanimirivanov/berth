import { bucketNameEvidenceAgeMs } from "../../../contracts/bucket-review.ts";
import type { InventoryInstance } from "../../../contracts/inventory.ts";
import type { StorageSnapshot } from "../../../contracts/oci-storage.ts";
import type { StorageTarget } from "../oci-storage/contract.ts";

/** Bucket name observations and external request activity are current for fifteen minutes. */
export const bucketEvidenceAgeMs = bucketNameEvidenceAgeMs;

/** A same-target name observation from the configured namespace, with identity evidence for ownership. */
export type NameObservation = { observedAt: string; refreshId?: string } & (
  | { kind: "available" | "collision" }
  | { kind: "owned"; instance: InventoryInstance }
);

/** One possibly billable dispatch, across periods while uncertain or tied to a live reserve. */
export interface BucketDispatch {
  id: string;
  /** The active or historical reserve that already funded the dispatch, if present. */
  reserve?: string;
  /** Null means accounting is unresolved even if the original dispatch preceded the meter cutoff. */
  chargedAt: string | null;
  /** The earliest dispatch time, in canonical UTC format. */
  dispatchedAt: string;
}

/** A complete tenant-wide ledger view within the one indicated UTC billing month. */
export interface RequestActivity {
  periodStart: string;
  observedAt: string;
  dispatches: readonly BucketDispatch[];
  /** Capacities include both spent and unspent portions until the reserve is released. */
  activeReserves: readonly {
    id: string;
    requests: number;
    kind?: "cleanup" | "other";
  }[];
}

/** One configured tenancy's retained observations. Use null for evidence that cannot qualify. */
export interface ReviewEvidence {
  target: StorageTarget;
  account: unknown;
  allowances: StorageSnapshot | null;
  bucket: NameObservation | null;
  requests: RequestActivity | null;
  /** The independent coverage watermark when combining request activity from two ledgers. */
  externalRequestObservedAt?: string;
}

/** The reader binds every result to the same tenancy and requested name before projection.
 * Return request activity only with full scope and coverage, including unresolved earlier
 * dispatches and previous-period charges against still-active reserves.
 */
export interface BucketReviewReader {
  read(name: string, now: number): Promise<ReviewEvidence>;
}
