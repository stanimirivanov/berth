import {
  decodeOwnerEvidenceResult,
  decodeStorageSnapshot,
  type OwnerSubmission,
} from "../../contracts/oci-storage";
import type { createOwnerSession } from "../owner-access/owner-session";

/** Read the saved tenancy-wide storage result through shared Owner access. */
export function readOciStorage(
  owner: ReturnType<typeof createOwnerSession>,
  isCurrent: () => boolean,
) {
  return owner.read(
    "/api/inventory/oci-storage",
    decodeStorageSnapshot,
    isCurrent,
  );
}

/** Save a qualified observation using the same Owner access as the protected read. */
export function saveOciAllowance(
  owner: ReturnType<typeof createOwnerSession>,
  submission: OwnerSubmission,
  isCurrent: () => boolean,
) {
  return owner.submitAllowanceEvidence(
    submission,
    decodeOwnerEvidenceResult,
    isCurrent,
  );
}
