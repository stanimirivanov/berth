import {
  decodeBucketVerification,
  decodeInventoryFocus,
  decodeInventoryPage,
} from "../../contracts/inventory.js";
import type { createOwnerSession } from "../owner-access/owner-session";
import type { InventoryReader } from "./inventory-reader";

const pageSize = 20;

/** Construct a bounded read without taking ownership of the browser credential. */
export function createInventoryReader(
  owner: Pick<ReturnType<typeof createOwnerSession>, "read" | "verifyBucket">,
): InventoryReader {
  return {
    page(after, isCurrent) {
      const query = new URLSearchParams({ limit: String(pageSize) });
      if (after !== null) {
        query.set("after", after);
      }
      return owner.read(
        `/api/inventory?${query}`,
        (value) => decodeInventoryPage(value, after, pageSize),
        isCurrent,
      );
    },
    focus(instance, isCurrent) {
      const query = new URLSearchParams({ instance });
      return owner.read(
        `/api/inventory?${query}`,
        (value) => decodeInventoryFocus(value, instance),
        isCurrent,
      );
    },
    verify(instance, isCurrent) {
      return owner.verifyBucket(
        instance,
        (value) => decodeBucketVerification(value, instance),
        isCurrent,
      );
    },
  };
}
