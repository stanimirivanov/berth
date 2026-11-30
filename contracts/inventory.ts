import {
  type BucketTeardownState,
  bucketTeardownStates,
  isOperationId,
  validTimestamp,
} from "./history-fields.js";

const cursor = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Inventory instance IDs and cursors share the canonical UUID form across UUID versions. */
export function isInventoryCursor(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && cursor.test(value);
}

const verificationUncertainties = [
  "verification-unavailable",
  "verification-inconclusive",
  "verification-mismatch",
  "verification-stale",
] as const;

/** Why the latest owner-requested observation could not establish current presence. */
export type VerificationUncertainty =
  (typeof verificationUncertainties)[number];

/** A verification response carries only public presence or uncertainty. */
export type BucketVerificationResult =
  | { kind: "verified-present"; item: InventoryInstance }
  | {
      kind: "uncertain";
      reason: VerificationUncertainty;
      item: InventoryInstance;
    };

/** Match the bounded public reasons accepted from the server. */
function isVerificationUncertainty(
  value: unknown,
): value is VerificationUncertainty {
  return verificationUncertainties.some((reason) => reason === value);
}

/** Retained presence and observation evidence for one Berth-managed instance. */
export type InventoryInstance = {
  instance: string;
  operation: string;
  displayName: string;
  region: string;
  namespace?: string;
  canVerify?: true;
  canTeardown?: true;
  teardown?: { operation: string; state: BucketTeardownState };
  observedAt: string;
} & (
  | {
      presence: "verified-present";
      lastVerifiedAt: string;
      uncertainty: null;
    }
  | {
      presence: "uncertain";
      lastVerifiedAt: string | null;
      uncertainty:
        | "create-unresolved"
        | "delete-unresolved"
        | VerificationUncertainty;
    }
);

/** Bounded Inventory projection carrying retained presence and offering coverage independently. */
export interface InventoryPage {
  offering: "oci-object-storage-bucket";
  coverage: "complete" | "incomplete";
  items: InventoryInstance[];
  next: string | null;
}

/** Decode fields only from a JSON object. */
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid Inventory record");
  return value as Record<string, unknown>;
}

/** Retain only the safe exact link and recorded teardown state from the Inventory response. */
function decodeTeardownLink(value: unknown) {
  const { operation, state } = record(value);
  const match = bucketTeardownStates.find((candidate) => candidate === state);
  if (!isOperationId(operation) || match === undefined)
    throw Error("Invalid teardown link");
  return { operation, state: match };
}

/** Require evidence that matches the presence state and project only public fields. */
export function decodeInventoryInstance(value: unknown): InventoryInstance {
  const {
    instance,
    operation,
    displayName,
    region,
    namespace,
    canVerify,
    canTeardown,
    teardown,
    presence,
    observedAt,
    lastVerifiedAt,
    uncertainty,
  } = record(value);
  if (
    !isInventoryCursor(instance) ||
    !isOperationId(operation) ||
    typeof displayName !== "string" ||
    typeof region !== "string" ||
    (namespace !== undefined &&
      (typeof namespace !== "string" ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(namespace) ||
        !/^[a-z]{2}-[a-z]+-[1-9][0-9]?$/.test(region) ||
        !/^[A-Za-z0-9._-]{1,256}$/.test(displayName) ||
        displayName === "." ||
        displayName === "..")) ||
    (canVerify !== undefined && canVerify !== true) ||
    (canTeardown !== undefined && canTeardown !== true) ||
    !validTimestamp(observedAt)
  )
    throw Error("Invalid Inventory instance");
  const operationEvidence =
    teardown === undefined ? {} : { teardown: decodeTeardownLink(teardown) };
  const identity = {
    instance,
    operation,
    displayName,
    region,
    observedAt,
    ...(namespace === undefined ? {} : { namespace }),
    ...(canVerify === true ? { canVerify: true as const } : {}),
    ...(canTeardown === true ? { canTeardown: true as const } : {}),
    ...operationEvidence,
  };
  if (
    presence === "verified-present" &&
    validTimestamp(lastVerifiedAt) &&
    uncertainty === null
  )
    return { ...identity, presence, lastVerifiedAt, uncertainty };
  if (
    presence === "uncertain" &&
    (lastVerifiedAt === null || validTimestamp(lastVerifiedAt)) &&
    (uncertainty === "create-unresolved" ||
      uncertainty === "delete-unresolved" ||
      isVerificationUncertainty(uncertainty))
  )
    return { ...identity, presence, lastVerifiedAt, uncertainty };
  throw Error("Invalid Inventory presence");
}

/** Project only public data and validate the size and continuation against this request. */
export function decodeInventoryPage(
  value: unknown,
  after: string | null,
  limit: number,
): InventoryPage {
  const { offering, coverage, items, next } = record(value);
  if (
    offering !== "oci-object-storage-bucket" ||
    (coverage !== "complete" && coverage !== "incomplete") ||
    !Array.isArray(items) ||
    items.length > limit
  )
    throw Error("Invalid Inventory page");
  const decodedItems = Array.from(items, decodeInventoryInstance);
  // Canonical UUID text has the same ordering as the retained ascending UUID keyset.
  if (
    next !== null &&
    (!isInventoryCursor(next) ||
      next !== decodedItems.at(-1)?.instance ||
      (after !== null && next <= after))
  )
    throw Error("Invalid Inventory page");
  return { offering, coverage, items: decodedItems, next };
}

/** Decode the result of one explicit verification. */
export function decodeBucketVerification(
  value: unknown,
  instance: string,
): BucketVerificationResult | { kind: "rejected" } {
  const { kind, reason, item } = record(value);
  if (kind === "rejected") return { kind };
  const row = decodeInventoryInstance(item);
  if (row.instance !== instance)
    throw Error("Invalid bucket verification instance");
  if (kind === "verified-present" && row.presence === "verified-present")
    return { kind, item: row };
  if (kind === "uncertain" && isVerificationUncertainty(reason))
    return { kind, reason, item: row };
  throw Error("Invalid bucket verification result");
}

/** Accept only a terminal complete projection for the one requested identity. */
export function decodeInventoryFocus(
  value: unknown,
  instance: string,
): InventoryPage {
  const page = decodeInventoryPage(value, null, 1);
  if (
    page.coverage !== "complete" ||
    page.next !== null ||
    page.items.some((row) => row.instance !== instance)
  )
    throw Error("Invalid focused Inventory page");
  return page;
}
