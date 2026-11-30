import { InjectionToken } from "@angular/core";
import type { BucketVerificationResult } from "../../contracts/inventory";
import type { OwnerRead } from "../owner-access/owner-session";
import type { InventoryPage } from "./inventory-model";

/** Read the first page or follow an opaque cursor through Owner access. */
export interface InventoryReader {
  page(
    after: string | null,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<InventoryPage>>;
  /** Refresh exactly one retained projection without touching the provider. */
  focus(
    instance: string,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<InventoryPage>>;
  /** Request a provider read for only the selected saved identity. */
  verify(
    instance: string,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<BucketVerificationResult | { kind: "rejected" }>>;
}

/** The shell wires the same-origin Inventory reader into this feature. */
export const INVENTORY_READER = new InjectionToken<InventoryReader>(
  "Inventory reader",
);
