import {
  type BucketApproval,
  bucketRequestLimits,
} from "../../../contracts/bucket-review.ts";
import {
  type BucketTeardownPlan,
  bucketTeardownApprovalMs,
  bucketTeardownExecutionMs,
  bucketTeardownLimit,
} from "../../../contracts/bucket-teardown.ts";
import type { BucketTeardownState } from "../../../contracts/history-fields.ts";
import type {
  BucketScope,
  VerifiedBucketRemoval,
} from "../../application/bucket-provisioning/contract.ts";
import {
  type BucketTeardownLedger,
  teardownSteps,
} from "../../application/bucket-provisioning/teardown.ts";
import type { HistoryDetail } from "../../application/history/contract.ts";
import type { BucketDatabase } from "./bucket-retry.ts";

const scopeMatch = "(o.tenancy, p.namespace, p.region, p.compartment)";
/** Count all committed sends against this instance's unchanged cleanup limit. */
export const spentBucketCleanup = `SELECT count(*)::int FROM berth_bucket.teardown_request request
  JOIN berth_bucket.teardown cleanup ON cleanup.id = request.teardown WHERE cleanup.provisioning = o.id`;

const source =
  "berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan";

const activeProvision = `SELECT 1 FROM berth_bucket.operation other
  WHERE other.tenancy = o.tenancy AND other.state IN ('queued','waiting','creating','created','uncertain')
    AND other.retry_verified_at IS NULL AND other.retry_closed_at IS NULL
    AND other.verification_resolved_at IS NULL AND other.removed_at IS NULL`;

/** Prevent provisioning from competing with an approved teardown or a possible DELETE. */
export const activeBucketTeardown = `SELECT 1 FROM berth_bucket.teardown t
  JOIN berth_bucket.operation source ON source.id = t.provisioning
  WHERE source.tenancy = $2 AND t.state IN ('queued','checking','deleting','verifying','removal-unconfirmed')
    AND source.removed_at IS NULL`;

/** Store a point-in-time offer, bind it to exact saved identity and admit it under the tenancy lock. */
export function postgresBucketTeardown(
  scope: BucketScope,
  transaction: <T>(work: (sql: BucketDatabase) => Promise<T>) => Promise<T>,
  dispatchTransaction: <T>(
    work: (sql: BucketDatabase) => Promise<T>,
  ) => Promise<T | null>,
  removalTransaction: <T>(
    work: (sql: BucketDatabase) => Promise<T>,
  ) => Promise<T>,
  recordRemoval: (
    sql: BucketDatabase,
    evidence: VerifiedBucketRemoval,
  ) => Promise<boolean>,
  leaseMs: number,
  admissionOpen: (sql: BucketDatabase) => Promise<boolean>,
): BucketTeardownLedger {
  const coordinates = [
    scope.tenancy,
    scope.namespace,
    scope.region,
    scope.compartment,
  ];
  return {
    /** Review takes no allowance evidence and sends no OCI requests. */
    review(instance: string): Promise<BucketTeardownPlan | null> {
      return transaction(async (sql) => {
        const { rows } = await sql.query<{
          id: string;
          provisioning: string;
          name: string;
          reviewed_at: Date;
          approval_expires_at: Date;
          execution_expires_at: Date;
          remaining: number;
        }>(
          `WITH current AS (SELECT clock_timestamp() AS now),
          offered AS (
            INSERT INTO berth_bucket.teardown (
              provisioning, provider_id, reviewed_at, approval_expires_at, execution_expires_at, changed_at
            )
            SELECT o.id, o.provider_id, current.now, current.now + $6::int * interval '1 millisecond',
              current.now + $7::int * interval '1 millisecond', current.now
            FROM ${source}, current
            WHERE o.instance = $1 AND ${scopeMatch} = ($2,$3,$4,$5) AND o.removed_at IS NULL
              AND o.provider_id IS NOT NULL AND (o.verified_at IS NOT NULL OR o.retry_verified_at IS NOT NULL
                OR o.verification_resolved_at IS NOT NULL)
              AND NOT EXISTS (${activeBucketTeardown})
              AND (${spentBucketCleanup}) <= $8::int - $9::int
            RETURNING *
          ) SELECT offered.*, o.name, ($8::int - (${spentBucketCleanup})) AS remaining
            FROM offered JOIN berth_bucket.operation o ON o.id = offered.provisioning`,
          [
            instance,
            ...coordinates,
            bucketTeardownApprovalMs,
            bucketTeardownExecutionMs,
            bucketRequestLimits.cleanup,
            bucketTeardownLimit,
          ],
        );
        const row = rows[0];
        return row
          ? {
              id: row.id,
              provisioning: row.provisioning,
              instance,
              name: row.name,
              namespace: scope.namespace,
              region: scope.region,
              reviewedAt: row.reviewed_at.toISOString(),
              approvalExpiresAt: row.approval_expires_at.toISOString(),
              executionExpiresAt: row.execution_expires_at.toISOString(),
              requestLimit: bucketTeardownLimit,
              cleanupRemaining: row.remaining,
            }
          : null;
      });
    },
    /** Deliver the saved receipt on duplicate approval without granting any further writes. */
    approve(id: string): Promise<BucketApproval | null> {
      return transaction(async (sql) => {
        const { rows } = await sql.query<{ id: string }>(
          `WITH accepted AS (
            UPDATE berth_bucket.teardown t SET approved_at = clock_timestamp(), state = 'queued',
              changed_at = clock_timestamp()
            FROM ${source}
            WHERE t.id = $1 AND t.provisioning = o.id AND ${scopeMatch} = ($2,$3,$4,$5)
              AND $8::boolean AND t.approved_at IS NULL AND t.approval_expires_at > clock_timestamp()
              AND o.removed_at IS NULL AND t.provider_id = o.provider_id
              AND NOT EXISTS (${activeProvision}) AND NOT EXISTS (${activeBucketTeardown})
              AND NOT EXISTS (SELECT FROM berth_bucket.teardown prior
                WHERE prior.provisioning = o.id AND prior.approved_at IS NOT NULL
                  AND prior.changed_at >= t.reviewed_at)
              AND (${spentBucketCleanup}) <= $6::int - $7::int
            RETURNING t.id
          ) SELECT id FROM accepted UNION ALL
          SELECT t.id FROM berth_bucket.teardown t JOIN (${source}) ON o.id = t.provisioning
            WHERE t.id = $1 AND ${scopeMatch} = ($2,$3,$4,$5) AND t.approved_at IS NOT NULL`,
          [
            id,
            ...coordinates,
            bucketRequestLimits.cleanup,
            bucketTeardownLimit,
            await admissionOpen(sql),
          ],
        );
        return rows[0] ? { kind: "approved", operation: rows[0].id } : null;
      });
    },
    /** Claim one approved teardown and consume the delivery before beginning inspection. */
    claim(delivery) {
      return dispatchTransaction(async (sql) => {
        const { rows } = await sql.query<{
          id: string;
          name: string;
          instance: string;
          provider_id: string;
        }>(
          `SELECT t.id, o.name, o.instance, t.provider_id
          FROM berth_bucket.teardown t JOIN (${source}) ON o.id = t.provisioning
          WHERE ${scopeMatch} = ($1,$2,$3,$4) AND t.state = 'queued'
            AND t.execution_expires_at > clock_timestamp()
            AND o.removed_at IS NULL AND o.provider_id = t.provider_id`,
          coordinates,
        );
        const row = rows[0];
        if (!row) return null;
        const { rows: claims } = await sql.query<{ lease: string }>(
          `WITH delivery AS (
             INSERT INTO berth_bucket.delivery (tenancy, id) VALUES ($2,$3)
             ON CONFLICT DO NOTHING RETURNING id
           )
           UPDATE berth_bucket.teardown SET state = 'checking', changed_at = clock_timestamp(),
             lease = gen_random_uuid(),
             lease_until = LEAST(execution_expires_at, clock_timestamp() + $4::int * interval '1 millisecond')
           WHERE id = $1 AND EXISTS (SELECT FROM delivery) AND execution_expires_at > clock_timestamp()
           RETURNING lease`,
          [row.id, scope.tenancy, delivery, leaseMs],
        );
        const claim = claims[0];
        return claim
          ? {
              operation: row.id,
              lease: claim.lease,
              providerId: row.provider_id,
              target: { ...scope, name: row.name, instance: row.instance },
            }
          : null;
      });
    },
    /** A durable ordered reservation precedes each single provider call, including DELETE. */
    reserve(claim, step) {
      const order = teardownSteps.indexOf(step);
      return dispatchTransaction(async (sql) => {
        const result = await sql.query<{ remaining: number }>(
          `WITH allowed AS (
             UPDATE berth_bucket.teardown t SET
               state = CASE WHEN $7::int = 5 THEN 'deleting' ELSE t.state END,
               changed_at = clock_timestamp()
             FROM ${source} WHERE t.id = $1 AND t.lease = $2 AND t.lease_until > clock_timestamp()
               AND t.state = CASE WHEN $7::int = 6 THEN 'verifying' ELSE 'checking' END
               AND t.provisioning = o.id AND ${scopeMatch} = ($3,$4,$5,$6)
               AND ($7 = 0 OR t.revision IS NOT NULL)
               AND o.removed_at IS NULL AND o.provider_id = t.provider_id
               AND (SELECT count(*) FROM berth_bucket.teardown_request WHERE teardown = t.id AND charged_at IS NOT NULL) = $7
             RETURNING t.id, t.lease_until, t.changed_at
           ), committed AS (
             INSERT INTO berth_bucket.teardown_request (teardown, step, dispatched_at)
             SELECT id, $7, changed_at FROM allowed RETURNING teardown
           )
           SELECT floor(extract(epoch FROM (allowed.lease_until - transaction_timestamp())) * 1000)::int AS remaining
           FROM allowed JOIN committed ON committed.teardown = allowed.id`,
          [claim.operation, claim.lease, ...coordinates, order],
        );
        return result.rows[0]?.remaining ?? null;
      });
    },
    /** Fence evidence by lease and settle final absence atomically with releasing the name. */
    settle(claim, step, proof) {
      const write =
        proof.state === "removed" ? removalTransaction : transaction;
      return write(async (sql) => {
        const { rows } = await sql.query<{ now: Date }>(
          `SELECT clock_timestamp() AS now FROM berth_bucket.teardown t
             JOIN (${source}) ON o.id = t.provisioning
             JOIN berth_bucket.teardown_request r ON r.teardown = t.id AND r.step = $7
           WHERE t.id = $1 AND t.lease = $2 AND t.lease_until > clock_timestamp()
             AND ${scopeMatch} = ($3,$4,$5,$6) AND o.removed_at IS NULL AND o.provider_id = t.provider_id
             AND r.result IS NULL`,
          [
            claim.operation,
            claim.lease,
            ...coordinates,
            teardownSteps.indexOf(step),
          ],
        );
        const now = rows[0]?.now;
        if (!now) return false;
        let state = proof.state;
        if (state === "removed") {
          const recorded = await recordRemoval(sql, {
            target: claim.target,
            providerId: claim.providerId,
            observedAt: now.toISOString(),
            presence: "verified-absent",
          });
          if (!recorded) state = "removal-unconfirmed";
        }
        const continues = state === "checking" || state === "verifying";
        await sql.query(
          `UPDATE berth_bucket.teardown_request SET result = $3, charged_at = $4, provider_receipt = $5
            WHERE teardown = $1 AND step = $2`,
          [
            claim.operation,
            teardownSteps.indexOf(step),
            state,
            proof.received ? now : null,
            proof.receipt ?? null,
          ],
        );
        await sql.query(
          `UPDATE berth_bucket.teardown SET state = $2, changed_at = $3, revision = COALESCE($4, revision),
            lease = CASE WHEN $5 THEN lease END, lease_until = CASE WHEN $5 THEN lease_until END WHERE id = $1`,
          [claim.operation, state, now, proof.revision ?? null, continues],
        );
        return state === proof.state;
      });
    },
  };
}

/** Expiry ends the approval. A reserved DELETE remains a possible mutation until verified evidence resolves it. */
export async function expireBucketTeardown(
  sql: BucketDatabase,
  tenancy: string,
) {
  await sql.query(
    `UPDATE berth_bucket.teardown t SET
       state = CASE WHEN t.state IN ('deleting','verifying') THEN 'removal-unconfirmed'
         WHEN t.state = 'checking' THEN 'inspection-inconclusive' ELSE 'expired' END,
       changed_at = clock_timestamp(), lease = NULL, lease_until = NULL
     FROM berth_bucket.operation o WHERE o.id = t.provisioning AND o.tenancy = $1
       AND t.state IN ('queued','checking','deleting','verifying')
       AND (o.removed_at IS NOT NULL OR t.execution_expires_at <= clock_timestamp() OR t.lease_until <= clock_timestamp())`,
    [tenancy],
  );
}

/** Read a bounded set of retained teardowns in History's read-only transaction. */
export async function bucketTeardownHistory(
  sql: BucketDatabase,
  tenancy: string,
  operations: readonly string[],
): Promise<HistoryDetail[]> {
  const { rows } = await sql.query<{
    id: string;
    provisioning: string;
    instance: string;
    name: string;
    approved_at: Date;
    execution_expires_at: Date;
    changed_at: Date;
    state: BucketTeardownState;
    owner_removed_at: Date | null;
    cleanup_remaining: number;
    used: number;
    unresolved: number;
    mutation: number;
  }>(
    `SELECT t.*, o.instance, o.name, counts.*, $3::int - (${spentBucketCleanup}) AS cleanup_remaining
    FROM berth_bucket.teardown t JOIN berth_bucket.operation o ON o.id = t.provisioning
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS used, count(*) FILTER (WHERE charged_at IS NULL)::int AS unresolved,
        count(*) FILTER (WHERE charged_at IS NULL AND step = 5)::int AS mutation
      FROM berth_bucket.teardown_request WHERE teardown = t.id
    ) counts
    WHERE t.id = ANY($1::uuid[]) AND o.tenancy = $2 AND t.approved_at IS NOT NULL`,
    [operations, tenancy, bucketRequestLimits.cleanup],
  );
  return rows.map((row) => {
    const { state } = row;
    return {
      operation: row.id,
      kind: "bucket-teardown",
      teardown: {
        provisioning: row.provisioning,
        instance: row.instance,
        name: row.name,
        state: row.state,
        changedAt: row.changed_at.toISOString(),
        cleanupRemaining: row.cleanup_remaining,
        ...(state === "removed"
          ? { removedAt: row.changed_at.toISOString() }
          : {}),
        ...(row.owner_removed_at
          ? { ownerRemovedAt: row.owner_removed_at.toISOString() }
          : {}),
      },
      startedAt: row.approved_at.toISOString(),
      expiresAt: row.execution_expires_at.toISOString(),
      outcome:
        state === "removed"
          ? "succeeded"
          : state === "removal-unconfirmed"
            ? "needs-reconciliation"
            : state === "queued" ||
                state === "checking" ||
                state === "deleting" ||
                state === "verifying"
              ? "active"
              : "failed",
      phase: row.used ? "cleanup" : null,
      pendingUpload: false,
      cleanupRequested: true,
      objectRemoved: false,
      verdict: "partial",
      budgets: {
        normal: { used: 0, limit: 0 },
        cleanup: { used: row.used, limit: bucketTeardownLimit },
      },
      unresolved: { requests: row.unresolved, mutations: row.mutation },
    };
  });
}
