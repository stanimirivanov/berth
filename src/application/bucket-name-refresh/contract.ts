import type {
  NameObservation,
  RequestActivity,
  ReviewEvidence,
} from "../bucket-review/contract.ts";
import type { StorageTarget } from "../oci-storage/contract.ts";

/** One OCI connection and namespace in which bucket names are unique. */
export interface NameRefreshScope extends StorageTarget {
  namespace: string;
}

/** One attempt has ten minutes from acceptance, subject to billing rollover. */
export const nameRefreshWindowMs = 10 * 60_000;
/** The tenancy root counts toward the maximum number of bucket listings. */
export const nameRefreshListingLimit = 7;

/** Diagnostic refresh is a distinct, deliberate owner request. */
export type NameRefreshMode = "standard" | "diagnostic";

/** An admission failure reports the applicable local gate. */
export type NameRefreshRejection =
  | "invalid-request"
  | "account-unverified"
  | "headroom-unknown"
  | "headroom-stale"
  | "insufficient-headroom"
  | "diagnostic-headroom-known"
  | "cleanup-unverified"
  | "cleanup-reserve-active"
  | "diagnostic-limit-reached"
  | "evidence-unavailable";

/** Explain incomplete coverage with bounded codes instead of provider error text. */
export type NameRefreshGap =
  | NameRefreshRejection
  | "expired"
  | "period-ended"
  | "provider-timeout"
  | "provider-failed"
  | "invalid-reply"
  | "wrong-scope"
  | "paginated"
  | "partial-coverage"
  | "compartment-lifecycle-unverified"
  | "listing-limit-exceeded";

/** Identical owner request IDs replay the original durable decision. */
export type NameRefreshStart =
  | { kind: "accepted"; id: string }
  | { kind: "rejected"; reason: NameRefreshRejection };

/** Saved status is independent of OCI and contains no namespace-wide name list. */
export interface NameRefreshStatus {
  attempt: {
    id: string;
    mode: NameRefreshMode;
    phase: "pending" | "complete" | "incomplete";
    acceptedAt: string;
    expiresAt: string;
    dispatches: number;
    required: number | null;
    covered: number;
    observedAt: string | null;
    gap: NameRefreshGap | null;
  } | null;
  lastCompleteAt: string | null;
}

/** External evidence is read locally for the exact target at the tenancy ledger clock. */
export type ReadNameRefreshEvidence = (
  now: number,
) => Promise<
  Omit<ReviewEvidence, "target" | "bucket"> & { target: NameRefreshScope }
>;

/** Return the expiry of the current eligibility evidence or the applicable rejection reason. */
export type QualifyNameRefresh = (
  mode: NameRefreshMode,
  now: number,
  activity: RequestActivity,
  required: number,
) => Promise<number | NameRefreshRejection>;

/** A provider receipt identifies one dated complete response. */
export interface NameRefreshReceipt {
  requestId: string;
  observedAt: string;
}

/** The fetch results carry a bound scope, coverage, pagination and receipt. */
interface CompleteRefreshReply {
  scope: NameRefreshScope;
  coverage: "complete";
  nextPage: null;
  receipt: NameRefreshReceipt;
}

/** Full hierarchy discovery returns descendants of the implicit tenancy root. */
export interface NameRefreshDiscoveryReply extends CompleteRefreshReply {
  compartments: readonly { id: string; lifecycle: string }[];
}

/** One list response covers the single specified compartment, including the root. */
export interface NameRefreshListingReply extends CompleteRefreshReply {
  compartment: string;
  names: readonly string[];
}

/** The application validates every provider reply and never follows pagination. */
export interface NameRefreshProvider {
  discover(scope: NameRefreshScope, signal: AbortSignal): Promise<unknown>;
  list(
    scope: NameRefreshScope,
    compartment: string,
    signal: AbortSignal,
  ): Promise<unknown>;
}

/** Each eligible delivery commits one possible provider dispatch. */
export interface NameRefreshDispatch {
  id: string;
  attempt: string;
  compartment: string | null;
  remainingMs: number;
}

/** Receipt metadata and validated data can settle only their matching committed request. */
export type NameRefreshResult =
  | { kind: "discovery"; receipt: NameRefreshReceipt; compartments: string[] }
  | {
      kind: "discovery-over-limit";
      receipt: NameRefreshReceipt;
      required: number;
    }
  | { kind: "listing"; receipt: NameRefreshReceipt; names: string[] }
  | { kind: "incomplete"; gap: NameRefreshGap };

/** Return the saved state reached by this delivery or idle on an ineligible delivery. */
export type NameRefreshDelivery =
  | "idle"
  | NonNullable<NameRefreshStatus["attempt"]>["phase"];

/** Durable admission, progress, and reads for one configured scope. */
export interface NameRefreshLedger {
  readonly scope: Readonly<NameRefreshScope>;
  start(
    requestId: string,
    mode: NameRefreshMode,
    qualifies: QualifyNameRefresh,
  ): Promise<NameRefreshStart>;
  status(id?: string): Promise<NameRefreshStatus>;
  reserve(
    delivery: string,
    qualifies: QualifyNameRefresh,
  ): Promise<
    NameRefreshDispatch | Extract<NameRefreshDelivery, "idle" | "incomplete">
  >;
  settle(
    dispatch: NameRefreshDispatch,
    result: NameRefreshResult,
    qualifies: QualifyNameRefresh,
  ): Promise<NameRefreshDelivery>;
  observe(name: string): Promise<NameObservation | null>;
}
