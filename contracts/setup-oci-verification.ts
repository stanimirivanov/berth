import {
  isSetupTargetAuthority,
  isSetupTargetRevision,
} from "./setup-target.js";

/** Only the independently scoped Pages service uses this managed-host endpoint. */
export const setupOciVerificationPath = "/api/setup-target/oci-verification";

/** Each intent reserves a fixed Object Storage budget and names the permitted Setup operation. */
export const setupOciIntents = [
  "saved-target",
  "reconnect",
  "rotate-key",
  "first-selection",
  "replace-target",
] as const;

/** Owner-selected authorization class for a single verification attempt. */
export type SetupOciIntent = (typeof setupOciIntents)[number];

/** Only these steps can reserve a possible Object Storage send. */
export const setupOciSteps = [
  "discovery-namespace",
  "search-namespace",
  "verify-namespace",
  "verify-buckets",
] as const;

/** Object Storage read slots are independently replayable. */
export type SetupOciStep = (typeof setupOciSteps)[number];

/** The database preserves these outcomes against a precommitted possible send. */
export type SetupOciOutcome = "ok" | "failed" | "unknown";

/** Identities already authorized in the ledger for this attempt. */
export interface SetupOciAttempt {
  authority: string;
  window: string;
  attempt: string;
}

/** Exact immutable D1 candidate and saved predecessor submitted for publication. */
export interface SetupOciActivation extends SetupOciAttempt {
  action: "activate";
  candidate: string;
  credentialVersion: string;
  expectedRevision: string | null;
  previousCandidate: string | null;
  previousCompartment: string | null;
  region: string;
  namespace: string;
  compartment: string;
}

/** Commands carry only fixed request slots, identities and response evidence. */
export type SetupOciBridgeCommand =
  | { action: "status"; candidate?: string }
  | (SetupOciAttempt & {
      action: "claim";
      step: SetupOciStep;
      compartment: string | null;
    })
  | (SetupOciAttempt & {
      action: "record";
      receipt: string;
      outcome: SetupOciOutcome;
      chargedAt: string | null;
      receiptDigest: string | null;
    })
  | (SetupOciAttempt & { action: "seal" })
  | SetupOciActivation;

/** Provider-free durable state for the requested candidate and its latest window. */
export interface SetupOciWindow {
  id: string;
  attempt: string;
  intent: SetupOciIntent;
  credentialVersion: string;
  expectedRevision: string | null;
  compartment: string | null;
  deadline: string;
  verifiedAt: string | null;
  proofExpiresAt: string | null;
  state: "open" | "sealed" | "verified" | "ready" | "expired" | "activated";
  reads: Partial<Record<SetupOciStep, SetupOciOutcome | null>>;
}

/** Active key custody and evidence are coordinates into immutable Pages storage. */
export interface SetupOciSavedReference {
  candidate: string;
  credentialVersion: string;
  window: string;
  attempt: string;
  compartment: string;
  verifiedAt: string;
}

/** The ledger publishes the runtime target and Setup custody independently. */
export interface SetupOciLedgerStatus {
  authority: string;
  tenancy: string;
  region: string;
  namespace: string;
  revision: string | null;
  saved: SetupOciSavedReference | null;
  window: SetupOciWindow | null;
}

/** Only a fresh dispatch decision confers authority to make one send. */
export type SetupOciClaim =
  | { kind: "unavailable" }
  | { kind: "replayed"; receipt: string; outcome: SetupOciOutcome | null }
  | {
      kind: "dispatch";
      receipt: string;
      operation: "get-namespace" | "list-buckets";
      deadline: string;
      remainingMs: number;
      tenancy: string;
      region: string;
      namespace: string;
      compartment: string | null;
    };

/** Narrow a decoded JSON object without accepting arrays. */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Only the expected number of keys can cross a private command seam. */
function fields(value: Record<string, unknown>, count: number) {
  return Object.keys(value).length === count;
}

/** Accept an opaque UUID or absent predecessor from an old selection. */
function revision(value: unknown): value is string | null {
  return value === null || isSetupTargetRevision(value);
}

/** Match the exact tenancy and compartment formats used by the ledger. */
function compartment(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^ocid1\.(compartment|tenancy)\.oc1\.\.[A-Za-z0-9]{1,128}$/.test(value)
  );
}

/** Validate provider coordinates before they can select a host or path. */
function region(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 32 &&
    /^[a-z]{2}(?:-[a-z]+)+-[1-9][0-9]?$/.test(value)
  );
}

/** Pin the namespace to one Object Storage path segment. */
function namespace(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(value);
}

/** The ledger and receipt adapter exchange canonical millisecond UTC values. */
export function isSetupOciTime(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  )
    return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

/** Admit only the operation classes accepted by the owner procedure. */
export function isSetupOciIntent(value: unknown): value is SetupOciIntent {
  return setupOciIntents.some((intent) => intent === value);
}

/** Decode the finite Object Storage dispatch vocabulary. */
function isStep(value: unknown): value is SetupOciStep {
  return setupOciSteps.some((step) => step === value);
}

/** Recognize saved results, including the distinction between absent and uncertain. */
function isOutcome(value: unknown): value is SetupOciOutcome {
  return value === "ok" || value === "failed" || value === "unknown";
}

/** Validate an opaque attempt before any SQL call. */
export function decodeSetupOciAttempt(
  value: unknown,
): SetupOciAttempt | undefined {
  const input = record(value);
  return isSetupTargetAuthority(input?.authority) &&
    isSetupTargetRevision(input.window) &&
    isSetupTargetRevision(input.attempt)
    ? {
        authority: input.authority,
        window: input.window,
        attempt: input.attempt,
      }
    : undefined;
}

/** Decode only operation-specific arguments so browser inputs cannot extend ledger privileges. */
export function decodeSetupOciBridgeCommand(
  value: unknown,
): SetupOciBridgeCommand | undefined {
  const input = record(value);
  if (!input) return undefined;
  if (input.action === "status") {
    if (fields(input, 1)) return { action: "status" };
    if (fields(input, 2) && isSetupTargetRevision(input.candidate))
      return { action: "status", candidate: input.candidate };
    return undefined;
  }
  const attempt = decodeSetupOciAttempt(input);
  if (!attempt) return undefined;
  switch (input.action) {
    case "claim":
      if (
        fields(input, 6) &&
        isStep(input.step) &&
        (input.step === "verify-buckets"
          ? compartment(input.compartment)
          : input.compartment === null)
      )
        return {
          ...attempt,
          action: input.action,
          step: input.step,
          compartment: input.compartment as string | null,
        };
      break;
    case "record":
      if (
        fields(input, 8) &&
        isSetupTargetRevision(input.receipt) &&
        isOutcome(input.outcome) &&
        (input.outcome === "unknown"
          ? input.chargedAt === null && input.receiptDigest === null
          : isSetupOciTime(input.chargedAt) &&
            typeof input.receiptDigest === "string" &&
            /^[a-f0-9]{64}$/.test(input.receiptDigest))
      )
        return {
          ...attempt,
          action: input.action,
          receipt: input.receipt,
          outcome: input.outcome,
          chargedAt: input.chargedAt as string | null,
          receiptDigest: input.receiptDigest as string | null,
        };
      break;
    case "seal":
      if (fields(input, 4)) return { ...attempt, action: input.action };
      break;
    case "activate":
      if (
        fields(input, 12) &&
        isSetupTargetRevision(input.candidate) &&
        isSetupTargetRevision(input.credentialVersion) &&
        revision(input.expectedRevision) &&
        revision(input.previousCandidate) &&
        (input.previousCompartment === null ||
          compartment(input.previousCompartment)) &&
        region(input.region) &&
        namespace(input.namespace) &&
        compartment(input.compartment)
      )
        return {
          ...attempt,
          action: input.action,
          candidate: input.candidate,
          credentialVersion: input.credentialVersion,
          expectedRevision: input.expectedRevision,
          previousCandidate: input.previousCandidate,
          previousCompartment: input.previousCompartment,
          region: input.region,
          namespace: input.namespace,
          compartment: input.compartment,
        };
      break;
  }
  return undefined;
}

/** Reject malformed scope, operation or countdown before provider transport is reached. */
export function decodeSetupOciClaim(value: unknown): SetupOciClaim | undefined {
  const input = record(value);
  if (input?.kind === "unavailable") return { kind: input.kind };
  if (!input || !isSetupTargetRevision(input.receipt)) return undefined;
  if (
    input.kind === "replayed" &&
    (input.outcome === null || isOutcome(input.outcome))
  ) {
    return { kind: input.kind, receipt: input.receipt, outcome: input.outcome };
  }
  if (
    input.kind !== "dispatch" ||
    (input.operation !== "get-namespace" &&
      input.operation !== "list-buckets") ||
    !isSetupOciTime(input.deadline) ||
    typeof input.remainingMs !== "number" ||
    !Number.isInteger(input.remainingMs) ||
    input.remainingMs < 0 ||
    input.remainingMs > 10_000 ||
    !compartment(input.tenancy) ||
    !input.tenancy.startsWith("ocid1.tenancy.") ||
    !region(input.region) ||
    !namespace(input.namespace) ||
    !(input.compartment === null || compartment(input.compartment))
  )
    return undefined;
  return {
    kind: input.kind,
    receipt: input.receipt,
    operation: input.operation,
    deadline: input.deadline,
    remainingMs: input.remainingMs,
    tenancy: input.tenancy,
    region: input.region,
    namespace: input.namespace,
    compartment: input.compartment,
  };
}

/** Decode durable window and read statuses for presentation and action gating. */
export function decodeSetupOciWindow(
  value: unknown,
): SetupOciWindow | undefined {
  const input = record(value);
  const reads = record(input?.reads);
  if (
    !input ||
    !isSetupTargetRevision(input.id) ||
    !isSetupTargetRevision(input.attempt) ||
    !isSetupOciIntent(input.intent) ||
    !isSetupTargetRevision(input.credentialVersion) ||
    !revision(input.expectedRevision) ||
    !(input.compartment === null || compartment(input.compartment)) ||
    !isSetupOciTime(input.deadline) ||
    !(input.verifiedAt === null || isSetupOciTime(input.verifiedAt)) ||
    !(input.proofExpiresAt === null || isSetupOciTime(input.proofExpiresAt)) ||
    !(
      input.state === "open" ||
      input.state === "sealed" ||
      input.state === "verified" ||
      input.state === "ready" ||
      input.state === "expired" ||
      input.state === "activated"
    ) ||
    !reads ||
    !Object.entries(reads).every(
      ([step, outcome]) =>
        isStep(step) && (outcome === null || isOutcome(outcome)),
    )
  )
    return undefined;
  return {
    id: input.id,
    attempt: input.attempt,
    intent: input.intent,
    credentialVersion: input.credentialVersion,
    expectedRevision: input.expectedRevision,
    compartment: input.compartment,
    deadline: input.deadline,
    verifiedAt: input.verifiedAt,
    proofExpiresAt: input.proofExpiresAt,
    state: input.state,
    reads,
  };
}

/** Load only saved references that can identify the exact immutable ciphertext and target. */
function savedReference(value: unknown): SetupOciSavedReference | undefined {
  const input = record(value);
  if (
    !isSetupTargetRevision(input?.candidate) ||
    !isSetupTargetRevision(input.credentialVersion) ||
    !isSetupTargetRevision(input.window) ||
    !isSetupTargetRevision(input.attempt) ||
    !compartment(input.compartment) ||
    !isSetupOciTime(input.verifiedAt)
  )
    return undefined;
  return {
    candidate: input.candidate,
    credentialVersion: input.credentialVersion,
    window: input.window,
    attempt: input.attempt,
    compartment: input.compartment,
    verifiedAt: input.verifiedAt,
  };
}

/** Decode and isolate one authoritative PostgreSQL status observation. */
export function decodeSetupOciLedgerStatus(
  value: unknown,
): SetupOciLedgerStatus | undefined {
  const input = record(value);
  if (
    !isSetupTargetAuthority(input?.authority) ||
    !compartment(input.tenancy) ||
    !input.tenancy.startsWith("ocid1.tenancy.") ||
    !region(input.region) ||
    !namespace(input.namespace) ||
    !revision(input.revision)
  )
    return undefined;
  const saved = input.saved === null ? null : savedReference(input.saved);
  const window =
    input.window === null ? null : decodeSetupOciWindow(input.window);
  if (saved === undefined || window === undefined) return undefined;
  return {
    authority: input.authority,
    tenancy: input.tenancy,
    region: input.region,
    namespace: input.namespace,
    revision: input.revision,
    saved,
    window,
  };
}
