import {
  decodeNameRefreshStart,
  decodeNameRefreshStatus,
  type NameRefreshRequest,
} from "../../../contracts/bucket-name-refresh";
import type { createOwnerSession } from "../../owner-access/owner-session";

/** Read the latest saved status for the current managed scope. */
export function readLatestNameRefresh(
  owner: ReturnType<typeof createOwnerSession>,
  isCurrent: () => boolean,
) {
  return owner.readNameRefresh(decodeNameRefreshStatus, isCurrent);
}

/** Submit or replay one deliberate refresh intent through Owner access. */
export function startNameRefresh(
  owner: ReturnType<typeof createOwnerSession>,
  intent: NameRefreshRequest,
  isCurrent: () => boolean,
) {
  return owner.startNameRefresh(intent, decodeNameRefreshStart, isCurrent);
}
