import type { PersistedState } from "alchemy/State/State";
import type { BucketAttributes } from "../providers/oci/bucket.ts";
import type { ProbeReceipt } from "../providers/oci/trial-object.ts";
import {
  decodeLedgerClaim,
  decodeTrialRecord,
  isLedgerId,
  isLedgerRecord,
  type LedgerClaim,
  type LedgerDatabase,
  ledgerResult,
  type TrialRecord,
} from "./ledger.ts";
import type { AllowanceException } from "./preflight.ts";
/** Closed durable phase vocabulary; terminal status comes from the ledger, not a local cache. */
export type Phase = "bucket" | "object" | "observe" | "cleanup";
/** One fixed operation checkpoint, owned by the same fence as all ledger requests. */
export interface ExecutionSnapshot {
  trial: TrialRecord;
  /** SQL records this link atomically with approval and retains it for cleanup. */
  retrySource?: string;
  /** Provider identity and revision retained from the original reconciliation. */
  retryBucket?: BucketAttributes;
  phase: Phase;
  bucket: BucketAttributes | null;
  receipt: ProbeReceipt | null;
  pending_upload: boolean;
  failed: boolean;
  cleanup_requested: boolean;
  object_removed: boolean;
  reason: string | null;
  /** Owner-installed SQL qualification survives lifecycle success; absent for legacy trials. */
  feasibility?: {
    mode: "free-functions-one-trial" | "free-plan-unknown-v1";
    policyVersion?: "free-plan-v1";
    functionsUsage?: "unknown";
    unknownAllowanceAccepted?: true;
    manualRecoveryReady?: true;
    /** Immutable owner-reviewed evidence retained by SQL with private fields. */
    allowanceException?: AllowanceException;
    verdict: "partial";
    functionsAllowance: "unknown";
    hardSpendingCap: false;
    scenario: "64x60-plus36x60-v1";
    scenarioCapacitySeconds: 6000;
    scenarioInvocations: 100;
    shutdownBy: number;
  };
}
/** Duplicate and busy deliveries cannot authorize work. */
export type OpenExecution =
  | { kind: "claimed"; claim: LedgerClaim; snapshot: ExecutionSnapshot }
  | { kind: "terminal" | "duplicate" | "busy" | "expired" };

/** The persisted revision and bucket identity used by conditional requests. */
function isBucket(
  value: unknown,
  operation: string,
): value is BucketAttributes {
  return (
    isLedgerRecord(value) &&
    Object.keys(value).length === 4 &&
    value.operation === operation &&
    isLedgerId(value.marker) &&
    typeof value.id === "string" &&
    /^ocid1\.bucket\.[A-Za-z0-9._-]{1,200}$/.test(value.id) &&
    validRevision(value.etag)
  );
}

/** SQL accepts an opaque, nonempty provider revision with at most 256 characters. */
function validRevision(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Array.from(value).length <= 256
  );
}

/** An object receipt belongs to the persisted bucket and immutable fixture digest. */
function isReceipt(
  value: unknown,
  bucket: BucketAttributes | null,
  digest: string,
): value is ProbeReceipt {
  return (
    bucket !== null &&
    isLedgerRecord(value) &&
    Object.keys(value).length === 3 &&
    value.bucketId === bucket.id &&
    value.digest === digest &&
    validRevision(value.etag)
  );
}

/** Owner-installed reports carry one of two retained Functions qualifications. */
function isFeasibility(
  value: unknown,
): value is NonNullable<ExecutionSnapshot["feasibility"]> {
  return (
    isLedgerRecord(value) &&
    (value.mode === "free-functions-one-trial" ||
      value.mode === "free-plan-unknown-v1") &&
    value.verdict === "partial" &&
    value.functionsAllowance === "unknown" &&
    value.hardSpendingCap === false &&
    value.scenario === "64x60-plus36x60-v1" &&
    value.scenarioCapacitySeconds === 6000 &&
    value.scenarioInvocations === 100 &&
    (value.policyVersion === undefined ||
      value.policyVersion === "free-plan-v1") &&
    (value.functionsUsage === undefined ||
      value.functionsUsage === "unknown") &&
    (value.unknownAllowanceAccepted === undefined ||
      value.unknownAllowanceAccepted === true) &&
    (value.manualRecoveryReady === undefined ||
      value.manualRecoveryReady === true) &&
    typeof value.shutdownBy === "number" &&
    Number.isFinite(value.shutdownBy)
  );
}

const reasons = new Set([
  "unresolved-provider-call",
  "deadline",
  "provider-rejected",
  "budget-or-lease",
  "state-uncertain",
  "external-removal",
]);

/** Validate the scope, checkpoint and retry references before using the retained projection. */
function decodeSnapshot(
  value: unknown,
  operation: string,
): ExecutionSnapshot | undefined {
  if (!isLedgerRecord(value)) return undefined;
  const trial = decodeTrialRecord(value.trial, operation);
  const {
    phase,
    bucket,
    receipt,
    pending_upload,
    failed,
    cleanup_requested,
    object_removed,
    reason,
    retrySource,
    retryBucket,
    feasibility,
  } = value;
  if (
    !trial ||
    (phase !== "bucket" &&
      phase !== "object" &&
      phase !== "observe" &&
      phase !== "cleanup") ||
    (bucket !== null &&
      (!isBucket(bucket, trial.operation) || bucket.marker !== trial.marker)) ||
    (receipt !== null && !isReceipt(receipt, bucket, trial.digest)) ||
    typeof pending_upload !== "boolean" ||
    typeof failed !== "boolean" ||
    typeof cleanup_requested !== "boolean" ||
    typeof object_removed !== "boolean" ||
    (reason !== null && (typeof reason !== "string" || !reasons.has(reason))) ||
    (retrySource !== undefined &&
      (!isLedgerId(retrySource) || retrySource === trial.operation)) ||
    (retryBucket !== undefined &&
      (!retrySource || !isBucket(retryBucket, retrySource))) ||
    (feasibility !== undefined && !isFeasibility(feasibility))
  )
    return undefined;
  return {
    trial,
    phase,
    bucket,
    receipt,
    pending_upload,
    failed,
    cleanup_requested,
    object_removed,
    reason,
    ...(retrySource && { retrySource }),
    ...(retryBucket && { retryBucket }),
    ...(feasibility && { feasibility }),
  };
}

/** A named refusal carries no claim. A claimed delivery must match the requested fence. */
function decodeOpen(
  value: unknown,
  operation: string,
  owner: string,
): OpenExecution | undefined {
  if (!isLedgerRecord(value)) return undefined;
  const { kind } = value;
  if (kind === "claimed") {
    const claim = decodeLedgerClaim(value.claim, operation, owner);
    const snapshot = decodeSnapshot(value.snapshot, operation);
    if (claim && snapshot) return { kind, claim, snapshot };
  } else if (
    (kind === "terminal" ||
      kind === "duplicate" ||
      kind === "busy" ||
      kind === "expired") &&
    Object.keys(value).length === 1
  ) {
    return { kind };
  }
  return undefined;
}

/** A malformed acknowledgement must be reconciled like a lost response. */
function executorError() {
  return Error("Executor state unavailable; reconcile without retry");
}

/** Restricted owner-installed SQL functions; all writes capture the immutable ledger claim. */
export function executorStore(db: LedgerDatabase) {
  /** Never expose SQL details or infer rejection after a lost commit response. */
  async function call(sql: string, values: unknown[]) {
    try {
      return await ledgerResult(db, sql, values);
    } catch {
      throw executorError();
    }
  }

  /** Every fenced checkpoint access supplies the same immutable ownership tuple. */
  const access = (claim: LedgerClaim, command: string, value: unknown = null) =>
    call("SELECT berth_executor.access($1,$2,$3,$4,$5::jsonb) AS result", [
      claim.operation,
      claim.owner,
      claim.generation,
      command,
      JSON.stringify(value),
    ]);

  return {
    /** Enable evidence recording when its additive migration has been installed. */
    inventoryEnabled: async () => {
      const result = await call(
        "SELECT to_regprocedure('berth_inventory.executor_receipt(uuid,uuid,bigint,uuid,uuid,jsonb)') IS NOT NULL AS result",
        [],
      );
      if (typeof result !== "boolean") throw executorError();
      return result;
    },
    /** Queue the exact identity-bearing OCI response after ownership is verified. */
    inventoryPresence: (
      claim: LedgerClaim,
      request: string,
      bucket: BucketAttributes,
    ) =>
      call(
        "SELECT berth_inventory.executor_presence($1,$2,$3,$4,$5::jsonb) AS result",
        [
          claim.operation,
          claim.owner,
          claim.generation,
          request,
          JSON.stringify(bucket),
        ],
      ),
    /** Preserve the precise delete revision before dispatch or the verified list after it. */
    inventoryReceipt: (
      claim: LedgerClaim,
      request: string,
      bucket: BucketAttributes,
      listing: string | null,
    ) =>
      call(
        "SELECT berth_inventory.executor_receipt($1,$2,$3,$4,$5,$6::jsonb) AS result",
        [
          claim.operation,
          claim.owner,
          claim.generation,
          request,
          listing,
          JSON.stringify(bucket),
        ],
      ),
    /** Publish queued evidence in a separate transaction from the cleanup fence. */
    publishInventory: (operation: string) =>
      call("SELECT berth_inventory.publish_executor($1) AS result", [
        operation,
      ]),
    /** Atomic claim and durable delivery deduplication under the operation row lock. */
    open: async (operation: string, owner: string, delivery: string) => {
      const result = await call(
        "SELECT berth_executor.open($1,$2,$3) AS result",
        [operation, owner, delivery],
      );
      const opened = decodeOpen(result, operation, owner);
      if (!opened) throw executorError();
      return opened;
    },
    /** Recheck a linked CREATE or PUT against its committed reservation at the send boundary. */
    confirmRetryDispatch: (claim: LedgerClaim, request: string) =>
      call(
        "SELECT berth_executor.confirm_retry_dispatch($1,$2,$3,$4) AS result",
        [claim.operation, claim.owner, claim.generation, request],
      ),
    /** Close an authorized reuse only after the child's object evidence is resolved. */
    finishRetainedRetry: (claim: LedgerClaim) =>
      call("SELECT berth_executor.finish_retained_retry($1,$2,$3) AS result", [
        claim.operation,
        claim.owner,
        claim.generation,
      ]),
    /** Guarded checkpoint commands and closed Alchemy bucket state. */
    access: async <T = unknown>(
      claim: LedgerClaim,
      command: string,
      value: unknown = null,
    ) => (await access(claim, command, value)) as T,
    /** Decode the current checkpoint under the same fence as its writes. */
    snapshot: async (claim: LedgerClaim) => {
      const snapshot = decodeSnapshot(
        await access(claim, "snapshot"),
        claim.operation,
      );
      if (!snapshot) throw executorError();
      return snapshot;
    },
    /** Read-only receipt projection; it does not claim or resume work. */
    report: async (operation: string) => {
      const result = await call("SELECT berth_executor.report($1) AS result", [
        operation,
      ]);
      if (result === null) return null;
      const snapshot = decodeSnapshot(result, operation);
      if (!snapshot) throw executorError();
      return snapshot;
    },
    /** API cleanup admission sets a durable flag; provider ownership is checked during execution. */
    cleanup: async (operation: string) => {
      await call("SELECT berth_executor.cleanup($1) AS result", [operation]);
      return { operation, status: "cleanup-requested" as const };
    },
  };
}

/** Public Alchemy payload accepted only by the closed SQL validator. */
export type BucketState = PersistedState;
