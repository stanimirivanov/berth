/** An identity in a scoped Cloudflare D1 reading. */
export interface D1DatabaseIdentity {
  readonly accountId: string;
  readonly name: string;
  readonly uuid: string;
}

/** Serializable ownership evidence retained from the authorized CREATE response. */
export interface D1CreateReceipt extends D1DatabaseIdentity {
  readonly source: "create-response";
}

/** The trusted caller's Free-plan finding for the configured account. */
export interface D1Allowance {
  readonly accountId: string;
  readonly plan: "free" | "paid" | "unknown";
}

/**
 * The trusted caller has checked the exact database schema and can exclude writes
 * to the same UUID from the emptiness reading through DELETE.
 */
export interface D1TeardownProof {
  readonly target: D1DatabaseIdentity;
  readonly empty: boolean;
  readonly writeExcluded: boolean;
}

/** A condition that prevents a scoped observation or mutation before dispatch. */
type D1Blocked = {
  readonly kind: "blocked";
  readonly reason:
    | "invalid-scope"
    | "quota-unverified"
    | "capacity"
    | "name-conflict"
    | "teardown-preconditions"
    | "cancelled";
};

/** A read that failed to establish the requested provider fact. */
export type D1Unknown = {
  readonly kind: "unknown";
  readonly reason:
    | "access"
    | "malformed-response"
    | "scope-mismatch"
    | "transport"
    | "provider-response"
    | "incomplete-inventory";
};

/** An authenticated provider acknowledgment that explicitly refuses a mutation. */
export type D1Rejected = {
  readonly kind: "rejected";
  readonly reason: "quota" | "provider";
};

/** A possible mutation for which the transport or acknowledgment left the outcome unresolved. */
type D1Uncertain = {
  readonly kind: "uncertain";
  readonly reason: D1Unknown["reason"];
};

/** A scoped, complete and unfiltered account inventory reading. */
export type D1Inventory =
  | {
      kind: "complete";
      accountId: string;
      databases: readonly D1DatabaseIdentity[];
    }
  | D1Unknown
  | D1Blocked;

/** The provider observation alone records presence or exact-UUID absence at read time. */
export type D1Presence =
  | { kind: "present" }
  | { kind: "absent" }
  | D1Blocked
  | D1Unknown;

/** DELETE acknowledgment is distinct from separately verified teardown. */
export type D1Removal =
  | { kind: "delete-acknowledged" }
  | Exclude<D1Presence, { kind: "present" }>
  | D1Rejected
  | D1Uncertain;

/** Operations for a bounded, empty and unbound D1 database. */
export interface D1Management {
  /** Read the configured account's inventory using one bounded request. */
  inventory(signal: AbortSignal): Promise<D1Inventory>;

  /** Dispatch CREATE once after verifying the account inventory. */
  create(
    allowance: D1Allowance,
    signal: AbortSignal,
  ): Promise<
    | { kind: "created"; receipt: D1CreateReceipt }
    | D1Blocked
    | D1Unknown
    | D1Rejected
    | D1Uncertain
  >;

  /** Observe the exact UUID held in a trusted, retained CREATE receipt. */
  get(receipt: D1CreateReceipt, signal: AbortSignal): Promise<D1Presence>;

  /** Dispatch DELETE once for the exact receipt after caller attestation and identity verification. */
  remove(
    receipt: D1CreateReceipt,
    proof: D1TeardownProof,
    signal: AbortSignal,
  ): Promise<D1Removal>;
}
