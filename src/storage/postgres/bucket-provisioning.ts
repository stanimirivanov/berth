import { bucketRequestLimits } from "../../../contracts/bucket-review.ts";
import { bucketTeardownLimit } from "../../../contracts/bucket-teardown.ts";
import {
  type BucketTeardownState,
  validTimestamp,
} from "../../../contracts/history-fields.ts";
import type {
  InventoryInstance,
  VerificationUncertainty,
} from "../../../contracts/inventory.ts";
import { usagePeriod } from "../../../contracts/oci-storage.ts";
import {
  type BucketClaim,
  type BucketScope,
  bucketRetryWriteLimit,
  type ProvisioningAdmission,
  type ProvisioningStore,
  type SavedBucketPlan,
  sameBucketScope,
  type VerifiedBucketRemoval,
} from "../../application/bucket-provisioning/contract.ts";
import { decodeOwnerTeardownEvidence } from "../../application/bucket-provisioning/owner-teardown-evidence.ts";
import type {
  BucketDispatch,
  ProjectedRequestActivity,
  RequestActivity,
} from "../../application/bucket-review/contract.ts";
import type { HistoryDetail } from "../../application/history/contract.ts";

import { untilAborted } from "../../http/bounded-json.ts";

import {
  nameRefreshActivity,
  persistExpiredNameRefreshes,
  postgresBucketNameRefresh,
} from "./bucket-name-refresh.ts";
import { type BucketDatabase, postgresBucketRetry } from "./bucket-retry.ts";
import {
  activeBucketTeardown,
  bucketTeardownHistory,
  expireBucketTeardown,
  postgresBucketTeardown,
  spentBucketCleanup,
} from "./bucket-teardown.ts";
import {
  bucketCanObserve,
  postgresBucketVerification,
} from "./bucket-verification.ts";

/** Acquire a dedicated connection for one ledger read or transaction. */
type BucketConnection = <T>(
  work: (db: BucketDatabase) => Promise<T>,
) => Promise<T>;

/** Give hosted final settlement and independent evidence intake distinct database permissions. */
interface BucketConnections {
  read: BucketConnection;
  write: BucketConnection;
  settlement: BucketConnection;
  removal: BucketConnection;
}

/** An operation joined to its immutable approval and aggregated request evidence. */
interface OperationRow {
  id: string;
  instance: string;
  name: string;
  state:
    | "queued"
    | "creating"
    | "created"
    | "succeeded"
    | "failed"
    | "uncertain"
    | "waiting"
    | "expired"
    | "changed"
    | "cancelled";
  region: string;
  namespace: string;
  compartment: string;
  approved_at: Date;
  scheduled_start_at: Date | null;
  expires_at: Date;
  changed_at: Date;
  last_verified_at: Date | null;
  verification_resolved_at: Date | null;
  verification_failed_at: Date | null;
  verification_failure: VerificationUncertainty | null;
  can_verify: boolean;
  spent: number;
  unresolved: number;
  mutations: number;
  cleanup_spent: number;
  teardown_id: string | null;
  teardown_state: BucketTeardownState | null;
  teardown_changed_at: Date | null;
}

const { operation: normalLimit, cleanup: cleanupLimit } = bucketRequestLimits;
const operationProjection = `
  SELECT o.*, p.region, p.namespace, p.compartment, p.execution_expires_at AS expires_at,
    p.execution_starts_at AS scheduled_start_at, r.spent, r.unresolved, r.mutations, (${spentBucketCleanup}) AS cleanup_spent,
    evidence.last_verified_at,
    failed.started_at AS verification_failed_at,
    COALESCE(failed.result, 'verification-unavailable') AS verification_failure,
    (${bucketCanObserve}) AS can_verify,
    teardown.id AS teardown_id, teardown.state AS teardown_state, teardown.changed_at AS teardown_changed_at
  FROM berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan
  CROSS JOIN LATERAL (
    SELECT (count(*) FILTER (WHERE a.scope IS DISTINCT FROM 'after-expiry')
        + (SELECT count(*) FROM berth_bucket.retry WHERE operation = o.id AND scope = 'original-window'))::int AS spent,
      count(*) FILTER (WHERE a.scope IS DISTINCT FROM 'after-expiry'
        AND charged_at IS NULL AND resolved_at IS NULL)::int AS unresolved,
      count(*) FILTER (WHERE a.scope IS DISTINCT FROM 'after-expiry'
        AND charged_at IS NULL AND resolved_at IS NULL AND action = 'create')::int AS mutations
    FROM berth_bucket.request q LEFT JOIN berth_bucket.retry a ON a.id = q.retry WHERE q.operation = o.id
  ) r
  CROSS JOIN LATERAL (
    SELECT max(observed_at) AS verification_at
    FROM berth_bucket.verification WHERE operation = o.id AND provider_id IS NOT NULL
  ) v
  CROSS JOIN LATERAL (
    SELECT GREATEST(o.verified_at, o.retry_verified_at, v.verification_at) AS last_verified_at
  ) evidence
  LEFT JOIN LATERAL (
    SELECT started_at, result FROM berth_bucket.verification
    WHERE operation = o.id AND (settled_at IS NOT NULL OR deadline <= clock_timestamp())
    ORDER BY started_at DESC, id DESC LIMIT 1
  ) failed ON failed.result IS DISTINCT FROM 'verified-present'
    AND (evidence.last_verified_at IS NULL OR failed.started_at > evidence.last_verified_at)
  LEFT JOIN LATERAL (
    SELECT id, state, changed_at FROM berth_bucket.teardown
    WHERE provisioning = o.id AND approved_at IS NOT NULL
    ORDER BY approved_at DESC, id DESC LIMIT 1
  ) teardown ON true
`;
const savedPlanProjection = `p.id, p.name, p.evidence, p.reviewed_activity AS "reviewedActivity",
  p.reviewed_at, p.expires_at, p.execution_starts_at, p.execution_expires_at, p.tenancy, p.namespace, p.region, p.compartment`;
/** Raw plan fields read only from the configured scope. PostgreSQL returns timestamps as Dates. */
type SavedPlanRow = Omit<
  SavedBucketPlan,
  | "reviewedAt"
  | "expiresAt"
  | "executionStartsAt"
  | "executionExpiresAt"
  | "scope"
> &
  BucketScope & {
    reviewed_at: Date;
    expires_at: Date;
    execution_starts_at: Date | null;
    execution_expires_at: Date;
  };

/** Convert PostgreSQL timestamps into the saved evidence vocabulary. */
function savedPlan(row: SavedPlanRow): SavedBucketPlan {
  return {
    id: row.id,
    name: row.name,
    scope: {
      tenancy: row.tenancy,
      namespace: row.namespace,
      region: row.region,
      compartment: row.compartment,
    },
    evidence: row.evidence,
    reviewedActivity: row.reviewedActivity,
    reviewedAt: row.reviewed_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    executionStartsAt: row.execution_starts_at?.toISOString() ?? null,
    executionExpiresAt: row.execution_expires_at.toISOString(),
  };
}

const preDispatch = "('queued', 'waiting')";
const retained =
  "('queued', 'waiting', 'creating', 'created', 'uncertain', 'succeeded')";
const maxEvidenceChecks = 30;
const evidenceIntervalMs = 30_000;

/** Project current state through the pre-existing History contract. */
function history(row: OperationRow, detail = false): HistoryDetail {
  const { state } = row;
  const requiresApproval = state === "changed" || state === "expired";
  const cancelled = state === "cancelled";
  const provisioning =
    state === "queued" || state === "waiting" || requiresApproval || cancelled
      ? { state, changedAt: row.changed_at.toISOString() }
      : undefined;
  return {
    operation: row.id,
    kind: "bucket-provisioning",
    ...(provisioning ? { provisioning } : {}),
    ...(detail && row.verification_resolved_at
      ? { bucketVerifiedAt: row.verification_resolved_at.toISOString() }
      : {}),
    startedAt: row.approved_at.toISOString(),
    ...(row.scheduled_start_at
      ? { scheduledStartAt: row.scheduled_start_at.toISOString() }
      : {}),
    expiresAt: row.expires_at.toISOString(),
    outcome:
      state === "succeeded"
        ? "succeeded"
        : state === "uncertain"
          ? "needs-reconciliation"
          : requiresApproval || cancelled || state === "failed"
            ? "failed"
            : "active",
    phase: row.spent ? "bucket" : null,
    pendingUpload: false,
    cleanupRequested: false,
    objectRemoved: false,
    verdict: "partial",
    budgets: {
      normal: { used: row.spent, limit: normalLimit },
      cleanup: { used: row.cleanup_spent, limit: cleanupLimit },
    },
    unresolved: { requests: row.unresolved, mutations: row.mutations },
  };
}

/** Use dated exact bucket evidence and the existing Inventory identity. */
function instance(row: OperationRow, scope: BucketScope): InventoryInstance {
  const verifiedAt = row.last_verified_at;
  const failed = row.verification_failed_at;
  const state = row.teardown_state;
  const removalPending =
    state === "deleting" ||
    state === "verifying" ||
    state === "removal-unconfirmed";
  const presenceChanged =
    state === "identity-changed" &&
    row.teardown_changed_at &&
    (!verifiedAt || row.teardown_changed_at > verifiedAt);
  const uncertainty = removalPending
    ? "delete-unresolved"
    : presenceChanged
      ? "verification-mismatch"
      : failed
        ? row.verification_failure
        : null;
  const sameScope =
    row.namespace === scope.namespace &&
    row.region === scope.region &&
    row.compartment === scope.compartment;
  const observedAt =
    removalPending || presenceChanged ? row.teardown_changed_at : failed;
  const canTeardown =
    sameScope &&
    verifiedAt &&
    cleanupLimit - row.cleanup_spent >= bucketTeardownLimit &&
    state !== "queued" &&
    state !== "checking" &&
    !removalPending;
  const identity = {
    instance: row.instance,
    operation: row.id,
    displayName: row.name,
    region: row.region,
    namespace: row.namespace,
    observedAt: (observedAt ?? verifiedAt ?? row.changed_at).toISOString(),
    ...(row.can_verify && sameScope ? { canVerify: true as const } : {}),
    ...(canTeardown ? { canTeardown: true as const } : {}),
    ...(state && row.teardown_id
      ? { teardown: { state, operation: row.teardown_id } }
      : {}),
  };
  return verifiedAt === null || uncertainty !== null
    ? {
        ...identity,
        presence: "uncertain",
        lastVerifiedAt: verifiedAt?.toISOString() ?? null,
        uncertainty: uncertainty ?? "create-unresolved",
      }
    : {
        ...identity,
        presence: "verified-present",
        lastVerifiedAt: verifiedAt.toISOString(),
        uncertainty: null,
      };
}

/** Combine immutable request evidence with still-active normal limits and protected cleanup. */
async function activity(
  sql: BucketDatabase,
  tenancy: string,
  now: number,
  exclude: string | null = null,
  retainOwnCleanup = false,
  includeNameRefresh = false,
  excludeRefresh: string | null = null,
): Promise<RequestActivity> {
  const { periodStart } = usagePeriod(now);
  const { rows: activeReserves } = await sql.query<{
    id: string;
    requests: number;
    kind: "cleanup" | "other";
  }>(
    `WITH live AS (
      SELECT o.id, o.state, o.retry_verified_at, o.verification_resolved_at, p.execution_expires_at FROM berth_bucket.operation o
      JOIN berth_bucket.plan p ON p.id = o.plan
      WHERE o.tenancy = $1 AND o.removed_at IS NULL AND o.retry_closed_at IS NULL AND o.state IN ${retained}
    )
    SELECT id::text || '-cleanup' AS id, $5::int AS requests, 'cleanup' AS kind FROM live
      WHERE $4::boolean OR id IS DISTINCT FROM $2::uuid
    UNION ALL
    SELECT id::text, $6::int, 'other' FROM live WHERE id IS DISTINCT FROM $2::uuid
      AND state <> 'succeeded' AND retry_verified_at IS NULL AND verification_resolved_at IS NULL
      AND execution_expires_at > $3
    UNION ALL
    SELECT a.id::text, $7::int, 'other' FROM berth_bucket.retry a JOIN live o ON o.id = a.operation
      WHERE o.id IS DISTINCT FROM $2::uuid AND o.retry_verified_at IS NULL
      AND o.verification_resolved_at IS NULL AND a.approved_at IS NOT NULL
      AND a.phase IN ('queued','creating','created')
      AND (CASE WHEN a.phase = 'queued' THEN a.creation_cutoff ELSE a.expires_at END) > $3
    LIMIT 100001`,
    [
      tenancy,
      exclude,
      new Date(now),
      retainOwnCleanup,
      cleanupLimit,
      normalLimit,
      bucketRetryWriteLimit,
    ],
  );
  const { rows } = await sql.query<{
    id: string;
    reserve: string | null;
    charged_at: Date | null;
    dispatched_at: Date;
  }>(
    `SELECT * FROM (
      SELECT r.id, (CASE WHEN a.scope = 'after-expiry' THEN a.id ELSE r.operation END)::text AS reserve,
        r.dispatched_at, r.charged_at
        FROM berth_bucket.request r JOIN berth_bucket.operation o ON o.id = r.operation
        LEFT JOIN berth_bucket.retry a ON a.id = r.retry WHERE o.tenancy = $1
      UNION ALL
      SELECT c.id, (CASE WHEN c.scope = 'original-window' THEN c.operation END)::text, c.started_at,
        CASE WHEN c.proof->>'kind' <> 'inconclusive' THEN c.observed_at END
        FROM berth_bucket.retry c JOIN berth_bucket.operation o ON o.id = c.operation WHERE o.tenancy = $1
      UNION ALL
      SELECT v.id, NULL, v.started_at,
        CASE WHEN v.result IN ('verified-present','verification-inconclusive','verification-mismatch','verification-stale')
          THEN v.settled_at END
        FROM berth_bucket.verification v JOIN berth_bucket.operation o ON o.id = v.operation WHERE o.tenancy = $1
      UNION ALL
      SELECT r.id, t.provisioning::text || '-cleanup', r.dispatched_at, r.charged_at
        FROM berth_bucket.teardown_request r JOIN berth_bucket.teardown t ON t.id = r.teardown
        JOIN berth_bucket.operation o ON o.id = t.provisioning WHERE o.tenancy = $1
      ) charges WHERE charged_at IS NULL OR charged_at >= $2 OR reserve::text = ANY($3::text[]) LIMIT 100001`,
    [tenancy, periodStart, activeReserves.map(({ id }) => id)],
  );
  const refresh = includeNameRefresh
    ? await nameRefreshActivity(sql, tenancy, now, periodStart, excludeRefresh)
    : { activeReserves: [], dispatches: [] };
  return {
    periodStart,
    observedAt: new Date(now).toISOString(),
    activeReserves: [...activeReserves, ...refresh.activeReserves],
    dispatches: [
      ...rows.map((row) => ({
        id: row.id,
        ...(row.reserve ? { reserve: row.reserve } : {}),
        dispatchedAt: row.dispatched_at.toISOString(),
        chargedAt: row.charged_at?.toISOString() ?? null,
      })),
      ...refresh.dispatches,
    ],
  };
}

/** Retained request activity must contain object records with the projected fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read possible dispatches and explicit non-dispatch dispositions from JSONB. */
function isProjectedDispatch(value: unknown): value is BucketDispatch {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    (value.reserve === undefined || typeof value.reserve === "string") &&
    validTimestamp(value.dispatchedAt) &&
    (value.chargedAt === null || validTimestamp(value.chargedAt)) &&
    (value.notDispatched === undefined ||
      (value.notDispatched === true && value.chargedAt === null))
  );
}

/** Keep unclassified reserves as evidence for the application cleanup check. */
function isProjectedReserve(
  value: unknown,
): value is ProjectedRequestActivity["activeReserves"][number] {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.requests === "number" &&
    Number.isSafeInteger(value.requests) &&
    (value.kind === undefined ||
      value.kind === "cleanup" ||
      value.kind === "other")
  );
}

/** Decode the retained database projection before evaluating request eligibility. */
function decodeProjectedActivity(
  value: unknown,
): ProjectedRequestActivity | null {
  if (!isRecord(value)) return null;
  const { coverageObservedAt, dispatches, activeReserves } = value;
  return validTimestamp(coverageObservedAt) &&
    Array.isArray(dispatches) &&
    dispatches.every(isProjectedDispatch) &&
    Array.isArray(activeReserves) &&
    activeReserves.every(isProjectedReserve)
    ? { coverageObservedAt, dispatches, activeReserves }
    : null;
}

/** Use the managed bucket ledger with the default migration 023 access. */
export function postgresBucketProvisioning(
  connections: BucketConnections,
  scope: BucketScope,
  leaseMs?: number,
): ProvisioningStore;

/** Opt in to the local refresh ledger after applying migration 024 and its local grants. */
export function postgresBucketProvisioning(
  connections: BucketConnections,
  scope: BucketScope,
  leaseMs: number | undefined,
  options: {
    nameRefresh: true;
    requestActivity?: true;
    setupReadiness?: { binding: string; required: boolean };
  },
): ProvisioningStore & {
  nameRefresh: ReturnType<typeof postgresBucketNameRefresh>;
};

/** Wire the durable ledger without coupling it to either the hosted trial or a provider SDK. */
export function postgresBucketProvisioning(
  connections: BucketConnections,
  scope: BucketScope,
  leaseMs = 20_000,
  options?: {
    nameRefresh: true;
    requestActivity?: true;
    setupReadiness?: { binding: string; required: boolean };
  },
): ProvisioningStore & {
  nameRefresh?: ReturnType<typeof postgresBucketNameRefresh>;
} {
  const { tenancy, namespace, region, compartment } = scope;
  const includeNameRefresh = options?.nameRefresh === true;
  if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 20_000)
    throw Error("Invalid lease");

  /** Read both request ledgers in the current transaction, with independent coverage watermarks. */
  async function managedActivity(
    sql: BucketDatabase,
    now: number,
    exclude: string | null = null,
    retainOwnCleanup = false,
    excludeRefresh: string | null = null,
  ): Promise<RequestActivity> {
    const local = await activity(
      sql,
      tenancy,
      now,
      exclude,
      retainOwnCleanup,
      includeNameRefresh,
      excludeRefresh,
    );
    if (!options?.requestActivity) return local;
    const { rows } = await sql.query<{
      retained: unknown;
    }>("SELECT berth_request_activity.projection($1, $2) AS retained", [
      tenancy,
      new Date(now),
    ]);
    return { ...local, external: decodeProjectedActivity(rows[0]?.retained) };
  }

  /** Pause new managed reservations while the owner holds admission for independent cleanup. */
  async function admissionOpen(sql: BucketDatabase): Promise<boolean> {
    if (!options?.requestActivity) return true;
    const { rows } = await sql.query<{ open: boolean }>(
      "SELECT berth_request_activity.admission_open($1) AS open",
      [tenancy],
    );
    return rows[0]?.open === true;
  }

  /** Serialize all admissions and request commitments for the same OCI tenancy. */
  function transaction<T>(
    work: (sql: BucketDatabase, expired: ReadonlySet<string>) => Promise<T>,
    connect = connections.write,
  ): Promise<T> {
    return connect(async (sql) => {
      await sql.query("BEGIN");
      try {
        await sql.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 175778))",
          [tenancy],
        );
        const expired = includeNameRefresh
          ? await persistExpiredNameRefreshes(sql, tenancy)
          : new Set<string>();
        const result = await work(sql, expired);
        await sql.query("COMMIT");
        return result;
      } catch (error) {
        await sql.query("ROLLBACK");
        throw error;
      }
    });
  }

  /** Gate new provider authority under the same lock as owner holds and request commitments. */
  function dispatchTransaction<T>(
    work: (sql: BucketDatabase) => Promise<T>,
    run: BucketConnection = transaction,
  ): Promise<T | null> {
    return run(async (sql) => {
      if (!(await admissionOpen(sql))) return null;
      return work(sql);
    });
  }

  /** Public projections can only read this ledger, including under the disposable fixture login. */
  function readOnly<T>(work: (sql: BucketDatabase) => Promise<T>): Promise<T> {
    return connections.read(async (sql) => {
      await sql.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        return await work(sql);
      } finally {
        await sql.query("ROLLBACK");
      }
    });
  }

  /** Close expired authority while retaining possible writes and their tenancy slot. */
  async function expire(sql: BucketDatabase): Promise<void> {
    await sql.query(
      `UPDATE berth_bucket.operation o SET
          state = CASE WHEN state IN ${preDispatch} THEN 'expired' ELSE 'uncertain' END,
          changed_at = clock_timestamp(), lease = NULL, lease_until = NULL, next_check_at = NULL
        FROM berth_bucket.plan p WHERE p.id = o.plan AND o.tenancy = $1
          AND (o.state IN ('queued', 'waiting', 'creating', 'created') AND p.execution_expires_at <= clock_timestamp()
            OR o.state IN ('creating', 'created') AND o.lease_until <= clock_timestamp()
              AND EXISTS (SELECT FROM berth_bucket.request WHERE operation = o.id AND charged_at IS NULL))`,
      [tenancy],
    );
  }

  /** Stop or defer this exact undispatched claim after rechecking the execution deadline under the lock. */
  async function deferCreation(
    sql: BucketDatabase,
    claim: BucketClaim,
    state: "waiting" | "changed",
  ): Promise<void> {
    await sql.query(
      `WITH checked AS (SELECT clock_timestamp() AS now)
        UPDATE berth_bucket.operation o SET
          state = CASE WHEN p.execution_expires_at <= checked.now THEN 'expired' ELSE $3 END,
          changed_at = checked.now, lease = NULL, lease_until = NULL,
          next_check_at = CASE WHEN $3 = 'waiting' AND p.execution_expires_at > checked.now
            THEN LEAST(p.execution_expires_at, checked.now + $4::integer * interval '1 millisecond') END
        FROM berth_bucket.plan p, checked
        WHERE p.id = o.plan AND o.id = $1 AND o.lease = $2 AND o.state IN ${preDispatch}`,
      [claim.operation, claim.lease, state, evidenceIntervalMs],
    );
  }

  /** A pending refresh pauses only work which would send a new create. */
  async function nameRefreshPending(sql: BucketDatabase) {
    if (!includeNameRefresh) return false;
    const pending = await sql.query(
      `SELECT FROM berth_bucket.name_refresh
        WHERE (tenancy, region, namespace) = ($1, $2, $3) AND phase = 'pending'`,
      [tenancy, region, namespace],
    );
    return pending.rowCount === 1;
  }

  const retry = postgresBucketRetry(scope, {
    transaction,
    readOnly,
    expire,
    nameRefreshPending,
    dispatchTransaction,
    /** Read the current saved plan and shared meter activity within the tenancy lock. */
    async qualify(sql, operation, now, qualifies, afterExpiry) {
      await sql.query("SET LOCAL statement_timeout = '2500ms'");
      const { rows } = await sql.query<SavedPlanRow>(
        `SELECT ${savedPlanProjection} FROM berth_bucket.plan p
          JOIN berth_bucket.operation o ON o.plan = p.id WHERE o.id = $1`,
        [operation],
      );
      const plan = rows[0];
      if (!plan) return { kind: "changed" };
      const current = await managedActivity(sql, now, operation, afterExpiry);
      try {
        return await untilAborted(AbortSignal.timeout(2500), () =>
          qualifies(
            savedPlan(plan),
            now,
            current,
            afterExpiry ? bucketRetryWriteLimit : undefined,
          ),
        );
      } catch {
        return { kind: "waiting" };
      }
    },
  });

  /** Record trusted evidence only for the exact saved identity, including after a name is reused. */
  async function recordRemoval(
    sql: BucketDatabase,
    evidence: VerifiedBucketRemoval,
  ): Promise<boolean> {
    const { target, providerId, observedAt, presence } = evidence;
    if (
      presence !== "verified-absent" ||
      target.tenancy !== tenancy ||
      target.namespace !== namespace ||
      target.region !== region ||
      target.compartment !== compartment
    )
      return false;
    const result = await sql.query(
      `UPDATE berth_bucket.operation o SET removed_at = $6, removal = $7
        FROM berth_bucket.plan p WHERE p.id = o.plan AND o.instance = $1
          AND (p.tenancy, p.namespace, p.region, p.compartment) = ($2,$3,$4,$5)
          AND o.provider_id = $8 AND o.name = $9 AND o.removed_at IS NULL
          AND $6 > GREATEST(o.retry_verified_at, o.verified_at,
            (SELECT max(observed_at) FROM berth_bucket.verification v WHERE v.operation = o.id AND v.provider_id = $8))
          AND $6 <= clock_timestamp()`,
      [
        target.instance,
        tenancy,
        namespace,
        region,
        compartment,
        observedAt,
        evidence,
        providerId,
        target.name,
      ],
    );
    return result.rowCount === 1;
  }

  /** Close expired operations before a teardown review, approval, claim or reservation. */
  const teardownTransaction: BucketConnection = (work) =>
    transaction(async (sql) => {
      await expire(sql);
      await retry.expire(sql);
      await expireBucketTeardown(sql, tenancy);
      return work(sql);
    });

  const teardown = postgresBucketTeardown(
    scope,
    teardownTransaction,
    (work) => dispatchTransaction(work, teardownTransaction),
    (work) => transaction(work, connections.settlement),
    recordRemoval,
    leaseMs,
    admissionOpen,
  );

  return {
    ...(includeNameRefresh && {
      nameRefresh: postgresBucketNameRefresh(
        scope,
        {
          transaction,
          readOnly,
          activity: (sql, now, exclude) =>
            managedActivity(sql, now, null, false, exclude),
        },
        leaseMs,
      ),
    }),
    retry,
    teardown,
    verification: postgresBucketVerification(
      scope,
      transaction,
      async (sql, name, now, qualifies) => {
        await sql.query("SET LOCAL statement_timeout = '2000ms'");
        const current = await managedActivity(sql, now);
        try {
          return await untilAborted(AbortSignal.timeout(2000), () =>
            qualifies(name, now, current),
          );
        } catch {
          return null;
        }
      },
      async (sql, id) => {
        const { rows } = await sql.query<OperationRow>(
          `${operationProjection}WHERE o.tenancy = $1 AND o.instance = $2 AND o.removed_at IS NULL`,
          [tenancy, id],
        );
        return rows[0] ? instance(rows[0], scope) : null;
      },
    ),
    scope: { tenancy, namespace, region, compartment },
    /** Review and approve against one locked tenancy view, including unmetered request charges. */
    admission<T>(project: (view: ProvisioningAdmission) => Promise<T>) {
      return transaction(async (sql) => {
        await expire(sql);
        await retry.expire(sql);
        await expireBucketTeardown(sql, tenancy);
        const setup = options?.setupReadiness;
        let setupBinding: string | null = null;
        if (setup) {
          await sql.query(
            "SELECT set_config('berth.setup_runtime', $1, true), set_config('berth.setup_required', $2, true)",
            [setup.binding, setup.required ? "on" : "off"],
          );
          const binding = await sql.query<{ binding: string | null }>(
            "SELECT berth_setup_control.runtime_binding($1, $2, $3) AS binding",
            [tenancy, setup.binding, setup.required],
          );
          setupBinding = binding.rows[0]?.binding ?? null;
        }
        const time = await sql.query<{ now: Date }>(
          "SELECT clock_timestamp() AS now",
        );
        const now = time.rows[0]?.now.getTime();
        if (now === undefined) throw Error("Missing database timestamp");
        return project({
          now,
          setupTargetReady: !setup || setupBinding !== null,
          activity: await managedActivity(sql, now),
          /** Preserve the link to an active operation or the most recent verified presence. */
          async existing(name) {
            const result = await sql.query<OperationRow>(
              operationProjection +
                `WHERE o.tenancy = $1 AND o.name = $2 AND o.removed_at IS NULL AND o.retry_closed_at IS NULL AND o.state IN ${retained}
                  AND (p.namespace, p.region, p.compartment) = ($3,$4,$5)`,
              [tenancy, name, namespace, region, compartment],
            );
            const row = result.rows[0];
            return row
              ? row.last_verified_at
                ? { instance: instance(row, scope) }
                : { operation: row.id }
              : null;
          },
          /** Save server-supplied evidence and target scope before returning the plan ID. */
          async savePlan(plan) {
            if (!sameBucketScope(plan.scope, scope))
              throw Error("Unexpected saved plan target");
            await sql.query(
              `INSERT INTO berth_bucket.plan (id, tenancy, namespace, region, compartment, name, reviewed_at, expires_at, execution_starts_at, execution_expires_at, evidence, reviewed_activity)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
              [
                plan.id,
                plan.scope.tenancy,
                plan.scope.namespace,
                plan.scope.region,
                plan.scope.compartment,
                plan.name,
                plan.reviewedAt,
                plan.expiresAt,
                plan.executionStartsAt,
                plan.executionExpiresAt,
                plan.evidence,
                plan.reviewedActivity,
              ],
            );
          },
          /** Admit only plans written for the same server-owned connection scope. */
          async plan(id) {
            const result = await sql.query<SavedPlanRow>(
              `SELECT ${savedPlanProjection} FROM berth_bucket.plan p
                 WHERE id = $1 AND tenancy = $2 AND namespace = $3 AND region = $4 AND compartment = $5
                  ${setup ? "AND p.setup_runtime_binding IS NOT DISTINCT FROM $6" : ""}`,
              setup
                ? [id, tenancy, namespace, region, compartment, setupBinding]
                : [id, tenancy, namespace, region, compartment],
            );
            const row = result.rows[0];
            return row ? savedPlan(row) : null;
          },
          /** Replay always returns the original operation, even after expiry or verified removal. */
          async approved(id) {
            const result = await sql.query<{ id: string }>(
              `SELECT o.id FROM berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan
                WHERE p.id = $1 AND (p.tenancy, p.namespace, p.region, p.compartment) = ($2,$3,$4,$5)`,
              [id, tenancy, namespace, region, compartment],
            );
            const row = result.rows[0];
            return row ? { kind: "approved", operation: row.id } : null;
          },
          /** A uniqueness conflict or expired proof cannot allocate a second authorization. */
          async accept(plan, evidenceDeadline) {
            if (!sameBucketScope(plan.scope, scope)) return null;
            const result = await sql.query<{ id: string }>(
              `INSERT INTO berth_bucket.operation (plan, tenancy, name)
                SELECT id, tenancy, name FROM berth_bucket.plan WHERE id = $1
                  AND (tenancy, namespace, region, compartment) = ($2,$3,$4,$5)
                  AND name = $6 AND LEAST(expires_at, execution_expires_at, $7::timestamptz) > clock_timestamp()
                  AND NOT EXISTS (${activeBucketTeardown})
                ON CONFLICT DO NOTHING RETURNING id`,
              [
                plan.id,
                tenancy,
                namespace,
                region,
                compartment,
                plan.name,
                new Date(evidenceDeadline),
              ],
            );
            const row = result.rows[0];
            return row ? { kind: "approved", operation: row.id } : null;
          },
        });
      });
    },
    /** Use the same tenancy lock as reserve. A lease alone grants no possible send. */
    cancel(operation) {
      return transaction(async (sql) => {
        const parameters = [operation, tenancy, namespace, region, compartment];
        const changed = await sql.query(
          `UPDATE berth_bucket.operation o SET
              state = 'cancelled', changed_at = clock_timestamp(),
              lease = NULL, lease_until = NULL, next_check_at = NULL
            FROM berth_bucket.plan p WHERE p.id = o.plan AND o.id = $1
              AND (p.tenancy, p.namespace, p.region, p.compartment) = ($2,$3,$4,$5)
              AND o.state IN ${preDispatch} AND p.execution_expires_at > clock_timestamp()
              AND NOT EXISTS (SELECT FROM berth_bucket.request r
                WHERE r.operation = o.id AND r.action = 'create')`,
          parameters,
        );
        if (changed.rowCount === 1) return true;
        const replay = await sql.query(
          `SELECT o.id FROM berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan
            WHERE o.id = $1 AND (p.tenancy, p.namespace, p.region, p.compartment) = ($2,$3,$4,$5)
              AND o.state = 'cancelled'`,
          parameters,
        );
        return replay.rowCount === 1;
      });
    },
    /** Deduplicate the gateway delivery and allocate authority only for an eligible queued phase. */
    claim(delivery, priority) {
      return dispatchTransaction(async (sql) => {
        await expire(sql);
        const duplicate = await sql.query(
          "SELECT FROM berth_bucket.delivery WHERE tenancy = $1 AND id = $2",
          [tenancy, delivery],
        );
        if (duplicate.rowCount) return null;
        const mayCreate =
          priority === undefined && !(await nameRefreshPending(sql));
        const result = await sql.query<BucketClaim>(
          `UPDATE berth_bucket.operation o SET lease = gen_random_uuid(),
              lease_until = LEAST(p.execution_expires_at, clock_timestamp() + $5::integer * interval '1 millisecond'),
              evidence_checks = o.evidence_checks + CASE WHEN o.state IN ${preDispatch} THEN 1 ELSE 0 END
            FROM berth_bucket.plan p WHERE p.id = o.plan
              AND (p.tenancy, p.namespace, p.region, p.compartment) = ($1,$2,$3,$4)
              AND (o.lease IS NULL OR o.lease_until <= clock_timestamp())
              AND (p.execution_starts_at IS NULL OR p.execution_starts_at <= clock_timestamp())
              AND p.execution_expires_at > clock_timestamp()
              AND (o.state = 'created' OR
                ($7 AND o.state IN ${preDispatch} AND o.evidence_checks < $6
                  AND (o.next_check_at IS NULL OR o.next_check_at <= clock_timestamp())))
            RETURNING o.id AS operation, o.lease`,
          [
            tenancy,
            namespace,
            region,
            compartment,
            leaseMs,
            maxEvidenceChecks,
            mayCreate,
          ],
        );
        const claim =
          result.rows[0] ?? (await retry.claim(sql, leaseMs, mayCreate));
        // A reconciliation probe leaves the delivery available when no read needed a lease.
        if (claim || priority === undefined)
          await sql.query(
            "INSERT INTO berth_bucket.delivery (tenancy, id) VALUES ($1,$2)",
            [tenancy, delivery],
          );
        return claim;
      });
    },
    /** Commit one normal request while the claim and required provisioning evidence are current. */
    reserve(claim, qualifies) {
      if (claim.retry) return retry.reserve(claim, qualifies);
      return dispatchTransaction(async (sql) => {
        const pending = await sql.query<SavedPlanRow & { now: Date }>(
          `SELECT ${savedPlanProjection}, clock_timestamp() AS now
            FROM berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan
            WHERE o.id = $1 AND o.lease = $2 AND o.lease_until > clock_timestamp()
              AND (p.tenancy, p.namespace, p.region, p.compartment) = ($3,$4,$5,$6)
              AND (p.execution_starts_at IS NULL OR p.execution_starts_at <= clock_timestamp())
              AND o.state IN ${preDispatch}`,
          [
            claim.operation,
            claim.lease,
            tenancy,
            namespace,
            region,
            compartment,
          ],
        );
        const plan = pending.rows[0];
        if (plan && (await nameRefreshPending(sql))) {
          await deferCreation(sql, claim, "waiting");
          return null;
        }
        const qualification = plan
          ? await qualifies(
              savedPlan(plan),
              plan.now.getTime(),
              await managedActivity(sql, plan.now.getTime(), claim.operation),
            )
          : null;
        // The scheduler subtracts monotonic elapsed time from before the reservation transaction.
        const result = await sql.query<{
          id: string;
          action: "create" | "get";
          name: string;
          instance: string;
          provider_id: string | null;
          remaining_ms: number;
        }>(
          `WITH claimed AS (
            UPDATE berth_bucket.operation o SET
              state = CASE WHEN state IN ${preDispatch} THEN 'creating' ELSE state END,
              next_check_at = NULL,
              changed_at = clock_timestamp(),
              lease_until = LEAST(o.lease_until, $7::timestamptz)
            FROM berth_bucket.plan p WHERE p.id = o.plan AND o.id = $1 AND o.lease = $2
              AND (p.tenancy, p.namespace, p.region, p.compartment) = ($3,$4,$5,$6)
              AND (o.state = 'created' OR (o.state IN ${preDispatch} AND $7::timestamptz IS NOT NULL))
              AND o.lease_until > clock_timestamp()
              AND (p.execution_starts_at IS NULL OR p.execution_starts_at <= clock_timestamp())
              AND LEAST(p.execution_expires_at, $7::timestamptz) > clock_timestamp()
              AND (SELECT count(*) FROM berth_bucket.request WHERE operation = o.id) < p.normal_limit
              AND NOT EXISTS (SELECT FROM berth_bucket.request WHERE operation = o.id AND charged_at IS NULL)
            RETURNING o.id, o.name, o.instance, o.provider_id, o.lease_until, o.state
          ), reservation AS (
            INSERT INTO berth_bucket.request (operation, lease, action)
            SELECT id, $2, CASE WHEN state = 'creating' THEN 'create' ELSE 'get' END FROM claimed
            RETURNING id, action, operation
          )
          SELECT reservation.id, reservation.action, claimed.name, claimed.instance, claimed.provider_id,
            floor(extract(epoch FROM (claimed.lease_until - transaction_timestamp())) * 1000)::int AS remaining_ms
            FROM reservation JOIN claimed ON reservation.operation = claimed.id`,
          [
            claim.operation,
            claim.lease,
            tenancy,
            namespace,
            region,
            compartment,
            qualification?.kind === "qualified"
              ? new Date(qualification.deadline)
              : null,
          ],
        );
        const row = result.rows[0];
        if (!row && qualification) {
          await deferCreation(
            sql,
            claim,
            qualification.kind === "changed" ? "changed" : "waiting",
          );
        }
        return row
          ? {
              id: row.id,
              action: row.action,
              expectedId: row.provider_id,
              remainingMs: row.remaining_ms,
              target: {
                tenancy,
                namespace,
                region,
                compartment,
                name: row.name,
                instance: row.instance,
              },
            }
          : null;
      });
    },
    /** Bind the dated observation to its request or preserve uncertainty under the same fence. */
    settle(claim, request, observation) {
      if (claim.retry) return retry.settle(claim, request, observation);
      return transaction(async (sql) => {
        const id = observation?.id ?? null;
        const result = await sql.query(
          `UPDATE berth_bucket.operation o SET
              state = CASE WHEN $5::text IS NULL THEN 'uncertain'
                WHEN r.action = 'create' THEN 'created' ELSE 'succeeded' END,
              provider_id = COALESCE(o.provider_id, $5), changed_at = clock_timestamp(),
              verified_at = CASE WHEN r.action = 'get' AND $5::text IS NOT NULL THEN clock_timestamp() END,
              lease = NULL, lease_until = NULL
            FROM berth_bucket.request r, berth_bucket.plan p
            WHERE r.operation = o.id AND p.id = o.plan AND o.id = $1 AND o.lease = $2
              AND (p.tenancy, p.namespace, p.region, p.compartment) = ($6,$7,$8,$9)
              AND o.lease_until > clock_timestamp() AND p.execution_expires_at > clock_timestamp()
              AND r.lease = $2 AND r.id = $3 AND r.action = $4 AND r.charged_at IS NULL
              AND (r.action = 'create' AND o.state = 'creating' AND o.provider_id IS NULL
                OR r.action = 'get' AND o.state = 'created' AND ($5::text IS NULL OR o.provider_id = $5))`,
          [
            claim.operation,
            claim.lease,
            request.id,
            request.action,
            id,
            tenancy,
            namespace,
            region,
            compartment,
          ],
        );
        if (!result.rowCount) return false;
        if (id !== null)
          await sql.query(
            "UPDATE berth_bucket.request SET charged_at = clock_timestamp(), observation = $2 WHERE id = $1",
            [request.id, observation],
          );
        return true;
      });
    },
    /** Preserve the trusted legacy intake for instances without a separate approved teardown. */
    recordVerifiedRemoval(evidence) {
      return transaction(async (sql) => {
        const managed = await sql.query(
          `SELECT FROM berth_bucket.teardown t JOIN berth_bucket.operation o ON o.id = t.provisioning
            WHERE o.instance = $1 AND t.approved_at IS NOT NULL`,
          [evidence.target.instance],
        );
        return !managed.rowCount && (await recordRemoval(sql, evidence));
      }, connections.removal);
    },
    /** Link dated provider proof without settling or rewriting the hosted operation or its requests. */
    recordOwnerTeardownEvidence(input) {
      const evidence = decodeOwnerTeardownEvidence(input, scope);
      if (!evidence) return Promise.resolve("rejected");
      return transaction(async (sql) => {
        const { rows } = await sql.query<{
          replay: boolean;
          eligible: boolean;
        }>(
          `SELECT (t.owner_removed_at IS NOT NULL AND o.removal = $5::jsonb) AS replay,
              (t.owner_removed_at IS NULL AND t.approved_at <= $4
                AND t.state IN ('objects-present','versions-present','uploads-present','inspection-inconclusive',
                  'identity-changed','provider-rejected','removal-unconfirmed','expired')
                AND NOT EXISTS (SELECT FROM berth_bucket.teardown later WHERE later.provisioning = t.provisioning
                  AND (later.approved_at, later.id) > (t.approved_at, t.id))) AS eligible
            FROM berth_bucket.teardown t JOIN berth_bucket.operation o ON o.id = t.provisioning
            WHERE t.id = $1 AND o.instance = $2 AND t.provider_id = $3`,
          [
            evidence.teardown,
            evidence.target.instance,
            evidence.providerId,
            evidence.deletion.acknowledgedAt,
            evidence,
          ],
        );
        if (rows[0]?.replay) return "already-recorded";
        if (!rows[0]?.eligible || !(await recordRemoval(sql, evidence)))
          return "rejected";
        await sql.query(
          "UPDATE berth_bucket.teardown SET owner_removed_at = $2 WHERE id = $1",
          [evidence.teardown, evidence.observedAt],
        );
        return "recorded";
      }, connections.removal);
    },
    history: {
      /** Serve the stable History cursor under a read-only transaction. */
      list(before = null, limit = 20) {
        return readOnly(async (sql) => {
          let approvedAt = null;
          if (before !== null) {
            // Keep PostgreSQL's microsecond precision for the keyset boundary.
            const anchor = await sql.query<{ approved_at: string }>(
              `SELECT approved_at::text FROM berth_bucket.operation WHERE tenancy = $1 AND id = $2
              UNION ALL
              SELECT t.approved_at::text FROM berth_bucket.teardown t
                JOIN berth_bucket.operation o ON o.id = t.provisioning
                WHERE o.tenancy = $1 AND t.id = $2 AND t.approved_at IS NOT NULL`,
              [tenancy, before],
            );
            approvedAt = anchor.rows[0]?.approved_at;
            if (approvedAt === undefined) throw Error("Unknown History cursor");
          }
          const { rows } = await sql.query<{ id: string; teardown: boolean }>(
            `SELECT id, teardown FROM (
               SELECT id, approved_at, false AS teardown FROM berth_bucket.operation WHERE tenancy = $1
               UNION ALL
               SELECT t.id, t.approved_at, true FROM berth_bucket.teardown t JOIN berth_bucket.operation o ON o.id = t.provisioning
                 WHERE o.tenancy = $1 AND t.approved_at IS NOT NULL
             ) entries WHERE $2::uuid IS NULL OR (approved_at, id) < ($3::timestamptz, $2)
             ORDER BY approved_at DESC, id DESC LIMIT $4`,
            [tenancy, before, approvedAt, limit + 1],
          );
          const selected = rows.slice(0, limit);
          const provision = await sql.query<OperationRow>(
            operationProjection +
              "WHERE o.tenancy = $1 AND o.id = ANY($2::uuid[])",
            [
              tenancy,
              selected.filter((row) => !row.teardown).map(({ id }) => id),
            ],
          );
          const teardownRecords = await bucketTeardownHistory(
            sql,
            tenancy,
            selected.filter((row) => row.teardown).map(({ id }) => id),
          );
          const indexed = new Map(
            [
              ...provision.rows.map((row) => history(row)),
              ...teardownRecords,
            ].map((record) => [record.operation, record]),
          );
          const items = selected.map(({ id }) => {
            const record = indexed.get(id);
            if (!record) throw Error("Missing retained operation");
            return record;
          });
          return {
            items,
            next:
              rows.length > limit ? (items.at(-1)?.operation ?? null) : null,
          };
        });
      },
      /** Preserve dates and spent requests for past and expired approvals. */
      detail(operation) {
        return readOnly(async (sql) => {
          const { rows } = await sql.query<OperationRow>(
            `${operationProjection}WHERE o.tenancy = $1 AND o.id = $2`,
            [tenancy, operation],
          );
          if (rows[0]) return history(rows[0], true);
          const records = await bucketTeardownHistory(sql, tenancy, [
            operation,
          ]);
          return records[0] ?? null;
        });
      },
    },
    inventory: {
      /** Read the exact managed identity even when it falls outside the cached page. */
      focus(id) {
        return readOnly(async (sql) => {
          const { rows } = await sql.query<OperationRow>(
            operationProjection +
              `WHERE o.tenancy = $1 AND o.instance = $2
                AND o.removed_at IS NULL AND o.retry_closed_at IS NULL
                AND o.state IN ('creating', 'created', 'uncertain', 'succeeded')`,
            [tenancy, id],
          );
          return {
            items: rows.map((row) => instance(row, scope)),
            next: null,
            coverage: "complete",
            offering: "oci-object-storage-bucket",
          };
        });
      },
      /** Keep verified buckets and unresolved writes visible until verified removal. */
      page(after = null, limit = 20) {
        return readOnly(async (sql) => {
          const { rows } = await sql.query<OperationRow>(
            operationProjection +
              `WHERE o.tenancy = $1 AND ($2::uuid IS NULL OR o.instance > $2)
              AND o.removed_at IS NULL AND o.retry_closed_at IS NULL
              AND o.state IN ('creating', 'created', 'uncertain', 'succeeded')
              ORDER BY o.instance LIMIT $3`,
            [tenancy, after, limit + 1],
          );
          const items = rows.slice(0, limit).map((row) => instance(row, scope));
          return {
            items,
            next: rows.length > limit ? (items.at(-1)?.instance ?? null) : null,
            coverage: "complete",
            offering: "oci-object-storage-bucket",
          };
        });
      },
    },
  };
}
