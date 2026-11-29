import type { InventoryPage } from "../../../contracts/inventory.ts";

export type { InventoryPage } from "../../../contracts/inventory.ts";
export {
  decodeInventoryPage,
  isInventoryCursor,
} from "../../../contracts/inventory.ts";

/** Read one retained Inventory page. The cursor names the last seen instance and remains opaque to callers. */
export interface InventoryReader {
  page(after?: string | null, limit?: number): Promise<InventoryPage>;
}
