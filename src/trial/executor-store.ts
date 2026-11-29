import type {
  CreatingResourceState,
  ResourceState,
} from "alchemy/State/ResourceState";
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
import {
  type AllowanceException,
  isRetainedAllowanceException,
} from "./preflight.ts";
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

const bucketStateKeys = new Set([
  "resourceType",
  "namespace",
  "fqn",
  "logicalId",
  "instanceId",
  "providerVersion",
  "status",
  "downstream",
  "bindings",
  "props",
  "attr",
  "old",
  "kind",
  "removalPolicy",
  "providerMode",
]);

/** Alchemy checkpoint with the exact persisted identity still typed after validation. */
type BucketState = ResourceState & { attr?: BucketAttributes | undefined };

/** Fixed SQL checkpoint mutations that acknowledge with JSON null. */
type CheckpointWrite =
  | "bucket"
  | "pending-upload"
  | "receipt"
  | "phase"
  | "failed"
  | "reason"
  | "object-removed"
  | "set-state"
  | "delete-state";

/** Bucket properties can identify only the current ledger operation. */
function bucketProps(
  value: unknown,
  operation: string,
): value is { operation: string } {
  return (
    isLedgerRecord(value) &&
    Object.keys(value).length === 1 &&
    value.operation === operation
  );
}

/** Alchemy can retain a full prior resource or just its applied data. */
function bucketPredecessor(
  value: unknown,
  operation: string,
  marker: string,
  depth: number,
) {
  if (depth > 4 || !isLedgerRecord(value)) return undefined;
  if (
    Object.keys(value).length === 3 &&
    bucketProps(value.props, operation) &&
    isBucket(value.attr, operation) &&
    value.attr.marker === marker &&
    Array.isArray(value.bindings) &&
    value.bindings.length === 0
  )
    return { props: value.props, bindings: [], attr: value.attr };
  const old = decodeBucketState(value, operation, marker, depth);
  if (!old?.props || !old.attr) return undefined;
  return { ...old, props: old.props, attr: old.attr };
}

/** Decode the fenced bucket before Alchemy or an inventory projection can use it. */
function decodeBucketState(
  value: unknown,
  operation: string,
  marker: string,
  depth = 0,
): BucketState | undefined {
  if (
    depth > 4 ||
    !isLedgerRecord(value) ||
    Object.keys(value).some((key) => !bucketStateKeys.has(key)) ||
    value.resourceType !== "Berth.OCI.Bucket" ||
    value.namespace != null ||
    value.fqn !== "bucket" ||
    value.logicalId !== "bucket" ||
    typeof value.instanceId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.instanceId) ||
    value.providerVersion !== 1 ||
    !Array.isArray(value.downstream) ||
    value.downstream.length !== 0 ||
    !Array.isArray(value.bindings) ||
    value.bindings.length !== 0 ||
    (value.props !== undefined && !bucketProps(value.props, operation)) ||
    (value.attr != null &&
      (!isBucket(value.attr, operation) || value.attr.marker !== marker)) ||
    (value.kind !== undefined && value.kind !== "resource") ||
    (value.removalPolicy !== undefined && value.removalPolicy !== "destroy") ||
    (value.providerMode !== undefined && value.providerMode !== "live") ||
    (Object.hasOwn(value, "old") && value.status !== "updating")
  )
    return undefined;
  const { status, props, attr } = value;
  const base = {
    resourceType: value.resourceType,
    namespace: undefined,
    fqn: value.fqn,
    logicalId: value.logicalId,
    instanceId: value.instanceId,
    providerVersion: value.providerVersion,
    downstream: [],
    bindings: [],
    ...(value.kind && { kind: value.kind }),
    ...(value.removalPolicy && { removalPolicy: value.removalPolicy }),
    ...(value.providerMode && { providerMode: value.providerMode }),
  } satisfies Omit<CreatingResourceState, "status" | "props">;
  if (status === "deleting") {
    return {
      ...base,
      status,
      attr: attr ?? undefined,
      ...(props && { props }),
    };
  }
  if (!props) return undefined;
  if (status === "creating")
    return { ...base, status, props, ...(attr && { attr }) };
  if (status === "updating") {
    const old = bucketPredecessor(value.old, operation, marker, depth + 1);
    if (!old) return undefined;
    return { ...base, status, props, ...(attr && { attr }), old };
  }
  if ((status === "created" || status === "updated") && attr)
    return { ...base, status, props, attr };
  return undefined;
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

const feasibilityKeys = new Set([
  "mode",
  "policyVersion",
  "functionsUsage",
  "unknownAllowanceAccepted",
  "manualRecoveryReady",
  "allowanceException",
  "verdict",
  "functionsAllowance",
  "hardSpendingCap",
  "scenario",
  "scenarioCapacitySeconds",
  "scenarioInvocations",
  "shutdownBy",
]);

/** Owner-installed reports carry one of two retained Functions qualifications. */
function isFeasibility(
  value: unknown,
): value is NonNullable<ExecutionSnapshot["feasibility"]> {
  return (
    isLedgerRecord(value) &&
    Object.keys(value).every((key) => feasibilityKeys.has(key)) &&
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
    (value.allowanceException === undefined ||
      (value.mode === "free-plan-unknown-v1" &&
        isRetainedAllowanceException(value.allowanceException))) &&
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
    /** The SQL checkpoint write must return its explicit acknowledgement. */
    access: async (
      claim: LedgerClaim,
      command: CheckpointWrite,
      value: unknown = null,
    ) => {
      if ((await access(claim, command, value)) !== null) throw executorError();
    },
    /** SQL null means no resource state under the current immutable fence. */
    bucketState: async (claim: LedgerClaim, marker: string) => {
      const result = await access(claim, "get-state");
      if (result === null) return null;
      const state = decodeBucketState(result, claim.operation, marker);
      if (!state) throw executorError();
      return state;
    },
    /** Read or write the proof-only external service through its fixed SQL contract. */
    synthetic: async (
      claim: LedgerClaim,
      value?: { bucket: boolean; object: boolean },
    ) => {
      const result = await access(claim, "synthetic", value ?? null);
      if (
        !isLedgerRecord(result) ||
        Object.keys(result).length !== 2 ||
        typeof result.bucket !== "boolean" ||
        typeof result.object !== "boolean" ||
        (result.object && !result.bucket) ||
        (value !== undefined &&
          (result.bucket !== value.bucket || result.object !== value.object))
      )
        throw executorError();
      return { bucket: result.bucket, object: result.object };
    },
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
