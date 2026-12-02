import { setupRuntimeConfirmationWindowMs } from "../../contracts/setup-readiness.js";

const creationStatuses = [
  "check-required",
  "neon-target-required",
  "oci-target-required",
  "neon-access-unverified",
  "managed-target-mismatch",
  "managed-unavailable",
  "review-available",
] as const;

/** Creation readiness is independent of access to retained History. */
export type SetupCreationReadiness = (typeof creationStatuses)[number];

/** Only Setup's configured public operations site can be opened from this panel. */
export type SetupReadiness =
  | {
      operationsOrigin: string;
      creation: "review-available";
      validForMs: number;
    }
  | {
      operationsOrigin: string | null;
      creation: Exclude<SetupCreationReadiness, "review-available">;
    };

/** Recognize a canonical HTTPS origin without user info, paths or query strings. */
export function setupOperationsOrigin(value: unknown): string | null {
  const url =
    typeof value === "string" && value.length <= 260 ? URL.parse(value) : null;
  return url?.protocol === "https:" && url.origin === value && !url.port
    ? url.origin
    : null;
}

/** Keep arbitrary response fields out of the readiness panel. */
export function decodeSetupReadiness(value: unknown): SetupReadiness {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "operationsOrigin" in value &&
    "creation" in value
  ) {
    const origin = setupOperationsOrigin(value.operationsOrigin);
    const creation = creationStatuses.find(
      (status) => status === value.creation,
    );
    if (creation === "review-available") {
      const validForMs = "validForMs" in value ? value.validForMs : undefined;
      if (
        origin &&
        typeof validForMs === "number" &&
        Number.isSafeInteger(validForMs) &&
        validForMs > 0 &&
        validForMs <= setupRuntimeConfirmationWindowMs
      ) {
        return { operationsOrigin: origin, creation, validForMs };
      }
    } else if (creation && (origin || value.operationsOrigin === null)) {
      return { operationsOrigin: origin, creation };
    }
  }
  throw new Error("Invalid operation readiness");
}
