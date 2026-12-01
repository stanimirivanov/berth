import { isOperationId } from "./history-fields.js";

/** The owner-only managed route starts refreshes and reads saved status. */
export const bucketNameRefreshPath = "/api/inventory/bucket-name-refresh";
const modes = ["standard", "diagnostic"] as const;
const rejections = [
  "invalid-request",
  "account-unverified",
  "headroom-unknown",
  "headroom-stale",
  "insufficient-headroom",
  "diagnostic-headroom-known",
  "cleanup-unverified",
  "cleanup-reserve-active",
  "diagnostic-limit-reached",
  "evidence-unavailable",
] as const;
const gaps = [
  ...rejections,
  "expired",
  "period-ended",
  "provider-timeout",
  "provider-failed",
  "invalid-reply",
  "wrong-scope",
  "paginated",
  "partial-coverage",
  "compartment-lifecycle-unverified",
  "listing-limit-exceeded",
] as const;
const phases = ["pending", "complete", "incomplete"] as const;

/** The owner chooses standard headroom admission or the bounded diagnostic exception. */
export type NameRefreshMode = (typeof modes)[number];
/** Fixed admission reasons safe to disclose to the owner. */
export type NameRefreshRejection = (typeof rejections)[number];
/** The saved reason an accepted attempt could not establish complete coverage. */
export type NameRefreshGap = (typeof gaps)[number];
/** A deliberate request keeps its identity until the owner receives a definitive reply. */
export interface NameRefreshRequest {
  requestId: string;
  mode: NameRefreshMode;
}

/** An owner start yields the durable attempt identifier or the admission reason. */
export type NameRefreshStart =
  | { kind: "accepted"; id: string }
  | { kind: "rejected"; reason: NameRefreshRejection };

/** Saved status contains neither namespace-wide names nor raw provider receipts. */
export interface NameRefreshStatus {
  attempt: {
    id: string;
    mode: NameRefreshMode;
    phase: (typeof phases)[number];
    acceptedAt: string;
    expiresAt: string;
    dispatches: number;
    required: number | null;
    covered: number;
    observedAt: string | null;
    gap: NameRefreshGap | null;
  } | null;
  lastCompleteAt: string | null;
  diagnosticEligible: boolean;
}

/** Narrow an untrusted JSON object before decoding its fields. */
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid name refresh envelope");
  return value as Record<string, unknown>;
}

/** Require one of the returned protocol literals. */
function listed<T extends string>(
  value: unknown,
  choices: readonly T[],
): value is T {
  return (
    typeof value === "string" && choices.some((choice) => value === choice)
  );
}

/** Require a canonical timestamp suitable for rendering as dated evidence. */
function timestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

/** Bound public counts even when discovery exceeded the listing cap. */
function count(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

/** Admit exactly one deliberate owner intent. */
export function decodeNameRefreshRequest(value: unknown): NameRefreshRequest {
  const input = record(value);
  const { requestId, mode } = input;
  if (
    Object.keys(input).length !== 2 ||
    typeof requestId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) ||
    !listed(mode, modes)
  )
    throw Error("Invalid name refresh request");
  return { requestId, mode };
}

/** Read the one optional saved attempt ID for a status request. */
export function readNameRefreshId(url: URL): string | undefined {
  if (!url.search) return undefined;
  const id = url.searchParams.get("id");
  if (url.searchParams.size !== 1 || !isOperationId(id))
    throw Error("Invalid name refresh ID");
  return id;
}

/** Project only the durable ID or bounded admission reason. */
export function decodeNameRefreshStart(value: unknown): NameRefreshStart {
  const { kind, id, reason } = record(value);
  if (kind === "accepted" && isOperationId(id)) return { kind, id };
  if (kind === "rejected" && listed(reason, rejections))
    return { kind, reason };
  throw Error("Invalid name refresh decision");
}

/** Decode the complete public status and discard all extraneous fields. */
export function decodeNameRefreshStatus(
  value: unknown,
  requested?: string,
): NameRefreshStatus {
  const { attempt, lastCompleteAt, diagnosticEligible } = record(value);
  if (typeof diagnosticEligible !== "boolean")
    throw Error("Invalid diagnostic refresh eligibility");
  if (lastCompleteAt !== null && !timestamp(lastCompleteAt))
    throw Error("Invalid name refresh observation time");
  if (attempt === null) return { attempt, lastCompleteAt, diagnosticEligible };
  const {
    id,
    mode,
    phase,
    acceptedAt,
    expiresAt,
    dispatches,
    required,
    covered,
    observedAt,
    gap,
  } = record(attempt);
  if (
    !isOperationId(id) ||
    (requested !== undefined && requested !== id) ||
    !listed(mode, modes) ||
    !listed(phase, phases) ||
    !timestamp(acceptedAt) ||
    !timestamp(expiresAt) ||
    !count(dispatches, 0, 8) ||
    (required !== null && !count(required, 1, 100_001)) ||
    !count(covered, 0, 7) ||
    (observedAt !== null && !timestamp(observedAt)) ||
    (gap !== null && !listed(gap, gaps))
  )
    throw Error("Invalid name refresh status");
  return {
    attempt: {
      id,
      mode,
      phase,
      acceptedAt,
      expiresAt,
      dispatches,
      required,
      covered,
      observedAt,
      gap,
    },
    lastCompleteAt,
    diagnosticEligible,
  };
}
