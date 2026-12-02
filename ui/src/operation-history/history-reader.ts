import { InjectionToken } from "@angular/core";
import type { BucketTeardownHistory } from "../../contracts/bucket-teardown";
import type { BucketProvisioningState } from "../../contracts/history-fields";
import type { OwnerRead } from "../owner-access/owner-session";

/** Browser-only allowlist; app counters are never provider allowances. */
export interface Operation {
  operation: string;
  kind?: "bucket-provisioning" | "bucket-teardown";
  teardown?: BucketTeardownHistory;
  provisioning?: { state: BucketProvisioningState; changedAt: string };
  bucketVerifiedAt?: string;
  startedAt: string;
  scheduledStartAt?: string;
  expiresAt: string;
  outcome: string;
  phase: string | null;
  pendingUpload: boolean;
  cleanupRequested: boolean;
  objectRemoved: boolean;
  verdict: "partial";
  budgets: {
    normal: { used: number; limit: number };
    cleanup: { used: number; limit: number };
    monitoring?: { used: number; limit: number };
    neon?: { used: number; limit: number };
  };
  unresolved: { requests: number; mutations: number };
}

/** A bounded History page with the cursor for reading the next older page. */
export interface HistoryPage {
  items: Operation[];
  next: string | null;
}

/** Forward isCurrent to Owner access so obsolete replies cannot verify the session. */
export interface HistoryReader {
  /** Read the newest page or continue from the retained cursor. */
  list(
    before: string | null,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<HistoryPage>>;
  /** Read exactly the selected operation. */
  detail(
    operation: string,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<Operation>>;
}

/** The shell provides the same-origin implementation for the History store. */
export const HISTORY_READER = new InjectionToken<HistoryReader>(
  "History reader",
);
