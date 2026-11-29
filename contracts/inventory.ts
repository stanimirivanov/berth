import { isOperationId, validTimestamp } from "./history-fields.js";

const cursor = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Inventory instance IDs and cursors share the canonical UUID form across UUID versions. */
export function isInventoryCursor(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && cursor.test(value);
}

/** Retained presence and observation evidence for one Berth-managed instance. */
export type InventoryInstance = {
  instance: string;
  operation: string;
  displayName: string;
  region: string;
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
      uncertainty: "create-unresolved" | "delete-unresolved";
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

/** Require evidence that matches the presence state and project only public fields. */
function decodeInstance(value: unknown): InventoryInstance {
  const {
    instance,
    operation,
    displayName,
    region,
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
    !validTimestamp(observedAt)
  )
    throw Error("Invalid Inventory instance");
  const identity = { instance, operation, displayName, region, observedAt };
  if (
    presence === "verified-present" &&
    validTimestamp(lastVerifiedAt) &&
    uncertainty === null
  )
    return { ...identity, presence, lastVerifiedAt, uncertainty };
  if (
    presence === "uncertain" &&
    (lastVerifiedAt === null || validTimestamp(lastVerifiedAt)) &&
    (uncertainty === "create-unresolved" || uncertainty === "delete-unresolved")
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
  // Canonical UUID text has the same ordering as the retained ascending UUID keyset.
  if (
    offering !== "oci-object-storage-bucket" ||
    (coverage !== "complete" && coverage !== "incomplete") ||
    !Array.isArray(items) ||
    items.length > limit ||
    (next !== null &&
      (!isInventoryCursor(next) ||
        items.length === 0 ||
        (after !== null && next <= after)))
  )
    throw Error("Invalid Inventory page");
  return { offering, coverage, items: Array.from(items, decodeInstance), next };
}
