const operationId =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const timestamp =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Match the canonical version-4 identifier used by retained History routes. */
export function isOperationId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length === 36 && operationId.test(value)
  );
}

/** Accept calendar dates and times in the retained wire format, including UTC offsets. */
export function validTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !timestamp.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    return false;
  }
  const date = value.slice(0, 10);
  return new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
}

/** Dated History states for provisioning before a possible create or after authority ends. */
export const bucketProvisioningStates = [
  "queued",
  "waiting",
  "expired",
  "changed",
  "cancelled",
] as const;

/** The History status of pending or concluded pre-create provisioning. */
export type BucketProvisioningState = (typeof bucketProvisioningStates)[number];

/** Persist closed diagnostics and never surface provider exception details. */
export const bucketTeardownStates = [
  "queued",
  "checking",
  "deleting",
  "verifying",
  "removed",
  "objects-present",
  "versions-present",
  "uploads-present",
  "inspection-inconclusive",
  "identity-changed",
  "provider-rejected",
  "removal-unconfirmed",
  "expired",
] as const;

/** Current retained step or reason no additional work is authorized. */
export type BucketTeardownState = (typeof bucketTeardownStates)[number];
