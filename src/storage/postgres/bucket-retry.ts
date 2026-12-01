import { bucketExecutionWindowMs } from "../../../contracts/bucket-review.ts";
import type {
  BucketClaim,
  BucketObservation,
  BucketReservation,
  BucketRetryLedger,
  BucketRetryProof,
  BucketScope,
  CreationQualification,
  QualifyCreation,
} from "../../application/bucket-provisioning/contract.ts";
import type { RetryStatus } from "../../application/retry/contract.ts";

/** The entry point injects one connection per read or short write transaction. */
export interface BucketDatabase {
  query<Row extends object>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

const ownerProcedure =
  "https://github.com/stanimirivanov/berth/blob/main/docs/trial/owner-recovery.md#4-stop-conditions-and-leftovers";
const continuationProcedure =
  "https://github.com/stanimirivanov/berth/blob/main/docs/trial/retry-continuation.md";
const maxReadMs = 2500;
const activeRetryPhases = "('queued','creating','created')";
const expiredRetry = `a.phase IN ${activeRetryPhases}
  AND (a.expires_at <= clock_timestamp()
    OR a.phase = 'queued' AND a.creation_cutoff <= clock_timestamp()
    OR (o.lease_until <= clock_timestamp()
      AND EXISTS (SELECT FROM berth_bucket.request q
        WHERE q.retry = a.id AND q.charged_at IS NULL AND q.resolved_at IS NULL)))`;
const stoppedPhase =
  "CASE WHEN a.phase = 'queued' THEN 'stopped' ELSE 'uncertain' END";

/** Retain the operation and the latest check as a single status view. */
interface RetryRow {
  operation: string;
  instance: string;
  name: string;
  state: string;
  provider_id: string | null;
  retry_verified_at: Date | null;
  verification_resolved_at: Date | null;
  removed_at: Date | null;
  retry_closed_at: Date | null;
  latest_retry_create_unresolved: boolean;
  original_approved_at: Date;
  original_cutoff: Date;
  now: Date;
  id: string | null;
  scope: "original-window" | "after-expiry" | null;
  started_at: Date | null;
  deadline: Date | null;
  observed_at: Date | null;
  proof: BucketRetryProof | null;
  source: string | null;
  phase:
    | "queued"
    | "creating"
    | "created"
    | "uncertain"
    | "succeeded"
    | "stopped"
    | null;
  proposal_at: Date | null;
  approve_by: Date | null;
  creation_cutoff: Date | null;
  expires_at: Date | null;
  approved_at: Date | null;
  evidence_key: string | null;
  headroom:
    | Extract<CreationQualification, { kind: "qualified" }>["headroom"]
    | null;
  spent: 0 | 1 | 2;
  unresolved: 0 | 1 | 2;
  checks: 0 | 1 | 2;
}

/** Dedicated transaction entry points share the exact tenancy lock used by bucket provisioning. */
interface RetryConnections {
  transaction<T>(work: (db: BucketDatabase) => Promise<T>): Promise<T>;
  readOnly<T>(work: (db: BucketDatabase) => Promise<T>): Promise<T>;
  expire(db: BucketDatabase): Promise<void>;
  nameRefreshPending(db: BucketDatabase): Promise<boolean>;
  admissionOpen(db: BucketDatabase): Promise<boolean>;
  qualify(
    db: BucketDatabase,
    operation: string,
    now: number,
    qualifies: QualifyCreation,
    afterExpiry: boolean,
  ): ReturnType<QualifyCreation>;
}

/** Keep the durable check and provider claim bound to the selected operation and configured scope. */
export function postgresBucketRetry(
  scope: BucketScope,
  access: RetryConnections,
) {
  const target = [
    scope.tenancy,
    scope.namespace,
    scope.region,
    scope.compartment,
  ];

  /** A status read is read-only even when a provider check has missed its deadline. */
  async function current(
    sql: BucketDatabase,
    operation: string,
    retry: string | null = null,
  ) {
    const { rows } = await sql.query<RetryRow>(
      `SELECT o.id AS operation, o.instance, o.name, o.state, o.provider_id, o.retry_verified_at,
         o.removed_at, o.retry_closed_at, o.verification_resolved_at, o.approved_at AS original_approved_at,
         p.execution_expires_at AS original_cutoff, clock_timestamp() AS now, check_run.*,
         COALESCE(latest.retry IS NOT NULL AND latest.charged_at IS NULL AND latest.resolved_at IS NULL, false)
           AS latest_retry_create_unresolved,
         (SELECT count(*)::int FROM berth_bucket.retry c
           WHERE c.operation = o.id AND c.scope = check_run.scope AND c.source = check_run.source) AS checks,
         (SELECT count(*)::int FROM berth_bucket.request q WHERE q.retry = check_run.id) AS spent,
         (SELECT count(*)::int FROM berth_bucket.request q
           WHERE q.retry = check_run.id AND q.charged_at IS NULL AND q.resolved_at IS NULL) AS unresolved
       FROM berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan
       LEFT JOIN LATERAL (SELECT q.retry, q.charged_at, q.resolved_at
           FROM berth_bucket.request q WHERE q.operation = o.id AND q.action = 'create'
           ORDER BY q.dispatched_at DESC, q.id DESC LIMIT 1) latest ON true
       LEFT JOIN LATERAL (SELECT a.id, a.scope, a.source, a.started_at, a.deadline, a.observed_at, a.proof,
           CASE WHEN ${expiredRetry} THEN ${stoppedPhase} ELSE a.phase END AS phase,
           a.proposal_at, a.approve_by, a.creation_cutoff, a.expires_at, a.approved_at, a.evidence_key, a.headroom
           FROM berth_bucket.retry a WHERE a.operation = o.id AND ($6::uuid IS NULL OR a.id = $6)
           ORDER BY a.started_at DESC, a.id DESC LIMIT 1) check_run ON true
       WHERE o.id = $1 AND (p.tenancy, p.namespace, p.region, p.compartment) = ($2,$3,$4,$5)`,
      [operation, ...target, retry],
    );
    return rows[0] ?? null;
  }

  /** Describe only the retained proof and a bounded, fixed recovery reason. */
  function status(row: RetryRow): RetryStatus {
    const common = {
      operation: row.operation,
      scope:
        row.scope ??
        (row.original_cutoff > row.now ? "original-window" : "after-expiry"),
      startedAt: (row.started_at ?? row.original_approved_at).toISOString(),
      observedAt: row.observed_at?.toISOString() ?? null,
      checks: { used: row.checks, limit: 2 },
    } as const;
    if (row.verification_resolved_at)
      return {
        ...common,
        stage: "completed",
        observedAt: row.verification_resolved_at.toISOString(),
        result: "owned-instance",
        reason: null,
        ownerProcedure: null,
      };
    if (row.id && !row.proof && row.deadline && row.deadline > row.now)
      return {
        ...common,
        stage: "checking-provider",
        result: null,
        reason: null,
        ownerProcedure: null,
      };
    if (
      !row.latest_retry_create_unresolved &&
      !row.retry_closed_at &&
      row.observed_at &&
      (row.proof?.kind === "present" ||
        row.proof?.kind === "create-cannot-complete")
    )
      return {
        ...common,
        stage: "completed",
        observedAt: row.observed_at.toISOString(),
        result:
          row.proof.kind === "present" ? "owned-instance" : "safe-write-needed",
        reason: null,
        ownerProcedure: null,
      };
    return {
      ...common,
      stage: "needs-attention",
      result: null,
      reason:
        row.proof?.kind === "ownership-conflict"
          ? "ownership-conflict"
          : row.latest_retry_create_unresolved
            ? "unresolved-prior-write"
            : row.retry_closed_at
              ? "retry-capacity-exhausted"
              : row.id && !row.proof
                ? "check-interrupted"
                : row.proof
                  ? "unresolved-prior-write"
                  : row.state === "uncertain"
                    ? "unresolved-prior-write"
                    : row.state === "succeeded"
                      ? "operation-completed"
                      : "operation-busy",
      ownerProcedure,
    };
  }

  /** Qualify using bounded SQL reads followed by the evidence callback. */
  function currentQualification(
    sql: BucketDatabase,
    row: RetryRow,
    qualifies: QualifyCreation,
  ) {
    return access.qualify(
      sql,
      row.operation,
      row.now.getTime(),
      qualifies,
      row.scope === "after-expiry",
    );
  }

  /** Release only exact terminal absence with no remaining proposal, authority or eligible check. */
  async function closeResolved(sql: BucketDatabase) {
    await sql.query(
      `WITH closable AS (
        SELECT o.id
        FROM berth_bucket.operation o
        JOIN berth_bucket.plan p ON p.id = o.plan
        JOIN LATERAL (
          SELECT q.id, q.resolved_at
          FROM berth_bucket.request q WHERE q.operation = o.id AND q.action = 'create'
          ORDER BY q.dispatched_at DESC, q.id DESC LIMIT 1
        ) latest ON true
        JOIN LATERAL (
          SELECT a.proof, a.source
          FROM berth_bucket.retry a WHERE a.operation = o.id
          ORDER BY a.started_at DESC, a.id DESC LIMIT 1
        ) observed ON true
        WHERE o.tenancy = $1 AND o.state = 'uncertain' AND o.retry_verified_at IS NULL
          AND o.retry_closed_at IS NULL AND o.removed_at IS NULL AND o.provider_id IS NULL
          AND latest.resolved_at IS NOT NULL AND observed.source = latest.id
          AND observed.proof->>'kind' = 'create-cannot-complete'
          AND observed.proof->>'dispatch' = latest.id::text
          AND NOT EXISTS (SELECT FROM berth_bucket.request q
            WHERE q.operation = o.id AND q.action = 'create' AND q.charged_at IS NULL AND q.resolved_at IS NULL)
          AND NOT EXISTS (SELECT FROM berth_bucket.retry a WHERE a.operation = o.id
            AND (a.phase IN ${activeRetryPhases}
              OR a.phase IS NULL AND a.headroom IS NOT NULL AND a.approve_by > clock_timestamp()))
          AND ((SELECT count(*) FROM berth_bucket.request q WHERE q.operation = o.id AND q.action = 'create') >= 3
            OR p.execution_expires_at <= clock_timestamp() AND (SELECT count(*) FROM berth_bucket.retry a
              WHERE a.operation = o.id AND a.scope = 'after-expiry' AND a.source = latest.id) >= 2)
      ) UPDATE berth_bucket.operation o
        SET retry_closed_at = clock_timestamp(), lease = NULL, lease_until = NULL
        FROM closable WHERE o.id = closable.id`,
      [scope.tenancy],
    );
  }

  /** Close expired Retry authority while retaining any send which may still complete. */
  async function expireRetry(sql: BucketDatabase) {
    await sql.query(
      `UPDATE berth_bucket.retry a SET phase = ${stoppedPhase}
        FROM berth_bucket.operation o
        WHERE a.operation = o.id AND o.tenancy = $1 AND ${expiredRetry}`,
      [scope.tenancy],
    );
    await closeResolved(sql);
  }

  /** Project one immutable linked authorization with its current recorded progress. */
  function authorization(row: RetryRow) {
    if (!row.id || !row.approved_at || !row.proposal_at || !row.expires_at)
      return null;
    const common = {
      operation: row.operation,
      kind: "bucket-provisioning",
      scope: "after-expiry",
      continuation: row.id,
      authorization: "approved",
      approvedAt: row.approved_at.toISOString(),
      startsAt: row.proposal_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
      ownerProcedure: continuationProcedure,
      requests: { spent: row.spent, unresolved: row.unresolved },
    } as const;
    if (row.phase === "succeeded")
      return {
        ...common,
        stage: "completed",
        progress: "completed",
        reason: null,
        ...(row.retry_verified_at
          ? { observedAt: row.retry_verified_at.toISOString() }
          : {}),
      } as const;
    if (
      row.phase === "stopped" ||
      row.phase === "uncertain" ||
      row.expires_at <= row.now
    )
      return {
        ...common,
        stage: "needs-attention",
        progress: "stopped",
        reason: row.latest_retry_create_unresolved
          ? "unresolved-prior-write"
          : "execution-stopped",
      } as const;
    return {
      ...common,
      stage: "continuing-provisioning",
      progress: "executing",
      reason: null,
    } as const;
  }

  const ledger: BucketRetryLedger = {
    /** Load the last recorded check without contacting OCI. */
    status(operation) {
      return access.readOnly(async (sql) => {
        const row = await current(sql, operation);
        return row ? status(row) : null;
      });
    },
    /** Reserve one read for a signed session, with at most two attempts per scope and dispatch. */
    begin(operation, session) {
      return access.transaction(async (sql) => {
        if (!(await access.admissionOpen(sql))) return null;
        await access.expire(sql);
        await expireRetry(sql);
        const row = await current(sql, operation);
        if (
          row?.state !== "uncertain" ||
          row.retry_verified_at ||
          row.verification_resolved_at ||
          row.retry_closed_at ||
          row.removed_at ||
          row.phase === "queued" ||
          row.phase === "creating" ||
          row.phase === "created" ||
          (row.headroom &&
            row.approve_by &&
            row.approve_by > row.now &&
            row.phase === null)
        )
          return null;
        const now = row.now.getTime();
        const cutoff = row.original_cutoff.getTime();
        const within = now < cutoff;
        if (!within && session.issuedAt < cutoff) return null;
        const deadline = Math.min(
          now + maxReadMs,
          session.expiresAt,
          within ? cutoff : Infinity,
        );
        if (deadline <= now) return null;
        const { rows } = await sql.query<{ id: string; source: string }>(
          `INSERT INTO berth_bucket.retry (operation, session, scope, source, started_at, deadline)
           SELECT $1, $2, $3, source.id, $4, $5
           FROM berth_bucket.request source
           WHERE source.operation = $1 AND source.action = 'create'
             AND source.id = (SELECT id FROM berth_bucket.request WHERE operation = $1 AND action = 'create'
               ORDER BY dispatched_at DESC, id DESC LIMIT 1)
             AND NOT EXISTS (SELECT FROM berth_bucket.retry q WHERE q.operation = $1
                 AND q.observed_at IS NULL AND q.deadline > clock_timestamp())
             AND NOT EXISTS (SELECT FROM berth_bucket.verification v WHERE v.operation = $1
                 AND v.settled_at IS NULL AND v.deadline > clock_timestamp())
             AND (SELECT count(*) FROM berth_bucket.retry q WHERE q.operation = $1 AND q.scope = $3 AND q.source = source.id) < 2
             AND ($3 = 'after-expiry'
               OR (SELECT count(*) FROM berth_bucket.retry q WHERE q.operation = $1 AND q.scope = $3)
                + (SELECT count(*) FROM berth_bucket.request q WHERE q.operation = $1) < 160)
           ON CONFLICT (operation, session) DO NOTHING RETURNING id, source`,
          [
            operation,
            session.id,
            within ? "original-window" : "after-expiry",
            row.now,
            new Date(deadline),
          ],
        );
        const check = rows[0];
        return check
          ? {
              ...check,
              expectedId: row.provider_id,
              target: { ...scope, name: row.name, instance: row.instance },
              remainingMs: deadline - now,
            }
          : null;
      });
    },
    /** Fence late results and retain the proof before changing the Inventory projection. */
    finish(operation, read, proof, qualifies) {
      return access.transaction(async (sql) => {
        const row = await current(sql, operation);
        if (
          !row ||
          row.id !== read.id ||
          row.proof ||
          row.state !== "uncertain" ||
          row.retry_verified_at ||
          row.verification_resolved_at ||
          row.removed_at ||
          row.provider_id !== read.expectedId
        )
          return row ? status(row) : null;
        const observed = await sql.query<{ observed_at: Date }>(
          `UPDATE berth_bucket.retry SET proof = $3, observed_at = clock_timestamp()
            WHERE operation = $1 AND id = $2 AND deadline > clock_timestamp()
            RETURNING observed_at`,
          [operation, read.id, proof],
        );
        const at = observed.rows[0]?.observed_at;
        if (!at) return status(row);
        if (proof.kind === "present") {
          await sql.query(
            "UPDATE berth_bucket.operation SET retry_verified_at = $2, provider_id = $3 WHERE id = $1",
            [operation, at, proof.observation.id],
          );
          await sql.query(
            "UPDATE berth_bucket.request SET resolved_at = $2 WHERE operation = $1 AND charged_at IS NULL AND resolved_at IS NULL",
            [operation, at],
          );
        }
        if (
          proof.kind === "create-cannot-complete" &&
          row.source === read.source &&
          proof.dispatch === read.source
        ) {
          await sql.query(
            "UPDATE berth_bucket.request SET resolved_at = $2 WHERE id = $1 AND charged_at IS NULL AND resolved_at IS NULL",
            [read.source, at],
          );
          const counts = await sql.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM berth_bucket.request WHERE operation = $1 AND action = 'create'",
            [operation],
          );
          if (
            (counts.rows[0]?.count ?? 3) < 3 &&
            row.scope === "original-window"
          ) {
            await sql.query(
              `UPDATE berth_bucket.retry SET phase = 'queued', creation_cutoff = $2, expires_at = $2
                WHERE id = $1 AND $2 > clock_timestamp()`,
              [read.id, row.original_cutoff],
            );
          } else if (
            (counts.rows[0]?.count ?? 3) < 3 &&
            row.scope === "after-expiry"
          ) {
            const qualification = await currentQualification(
              sql,
              { ...row, now: at },
              qualifies,
            );
            if (qualification.kind === "qualified") {
              const expires = at.getTime() + bucketExecutionWindowMs;
              const cutoff = Math.min(expires - 1000, qualification.deadline);
              await sql.query(
                `UPDATE berth_bucket.retry SET proposal_at = $2, approve_by = $3,
                  creation_cutoff = $4, expires_at = $5, evidence_key = $6, headroom = $7
                  WHERE id = $1 AND $3 > clock_timestamp()`,
                [
                  read.id,
                  at,
                  new Date(Math.min(cutoff, at.getTime() + 300_000)),
                  new Date(cutoff),
                  new Date(expires),
                  qualification.evidenceKey,
                  qualification.headroom,
                ],
              );
            }
          }
        }
        await closeResolved(sql);
        const retained = await current(sql, operation);
        return retained ? status(retained) : null;
      });
    },
    /** Restore Retry without provider I/O or approve one current, exact saved proposal. */
    continuation(operation, proposal, session, qualifies) {
      if (proposal) {
        return access.transaction(async (sql) => {
          await expireRetry(sql);
          const retained = await current(sql, operation, proposal);
          if (!retained || retained.id !== proposal) return null;
          const receipt = authorization(retained);
          if (receipt) return receipt;
          const row = await current(sql, operation);
          if (!row || row.id !== proposal) return null;
          if (
            !session ||
            session.expiresAt <= row.now.getTime() ||
            session.issuedAt < row.original_cutoff.getTime() ||
            !row.approve_by ||
            !row.headroom ||
            row.retry_closed_at ||
            row.approve_by <= row.now ||
            row.proof?.kind !== "create-cannot-complete" ||
            row.source !== row.proof.dispatch ||
            row.provider_id ||
            row.retry_verified_at ||
            row.verification_resolved_at ||
            row.removed_at
          )
            return null;
          const qualification = await currentQualification(sql, row, qualifies);
          if (
            qualification.kind !== "qualified" ||
            qualification.evidenceKey !== row.evidence_key
          ) {
            await sql.query(
              "UPDATE berth_bucket.retry SET phase = 'stopped' WHERE id = $1",
              [proposal],
            );
            await closeResolved(sql);
            return null;
          }
          const { rows } = await sql.query<{ approved_at: Date }>(
            `UPDATE berth_bucket.retry SET approved_at = clock_timestamp(), phase = 'queued'
              WHERE id = $1 AND phase IS NULL AND LEAST(approve_by, $2::timestamptz, $3::timestamptz) > clock_timestamp()
              RETURNING approved_at`,
            [
              proposal,
              new Date(session.expiresAt),
              new Date(qualification.deadline),
            ],
          );
          const approved = rows[0]?.approved_at;
          return approved
            ? authorization({ ...row, approved_at: approved, phase: "queued" })
            : null;
        });
      }
      return access.readOnly(async (sql) => {
        const row = await current(sql, operation);
        if (!row) return null;
        const approved = authorization(row);
        if (approved && !row.verification_resolved_at) return approved;
        const check = status(row);
        if (check.stage === "completed" && check.result === "owned-instance")
          return {
            operation,
            kind: "bucket-provisioning",
            stage: "completed",
            scope: check.scope,
            observedAt: check.observedAt,
          };
        if (row.phase === "succeeded" && row.retry_verified_at)
          return {
            operation,
            kind: "bucket-provisioning",
            stage: "completed",
            scope: "original-window",
            observedAt: row.retry_verified_at.toISOString(),
          };
        if (
          row.scope === "original-window" &&
          row.expires_at &&
          row.expires_at > row.now &&
          (row.phase === "queued" ||
            row.phase === "creating" ||
            row.phase === "created")
        )
          return {
            operation,
            stage: "continuing-provisioning",
            scope: "original-window",
            creationCutoff: row.original_cutoff.toISOString(),
            expiresAt: row.original_cutoff.toISOString(),
          };
        if (
          row.id &&
          row.proposal_at &&
          row.approve_by &&
          row.creation_cutoff &&
          row.expires_at &&
          row.headroom &&
          row.observed_at &&
          row.approve_by > row.now &&
          row.phase === null
        )
          return {
            operation,
            kind: "bucket-provisioning",
            stage: "waiting-for-approval",
            proposal: row.id,
            target: { ...scope, bucket: row.name, instance: row.instance },
            startsAt: row.proposal_at.toISOString(),
            approveBy: row.approve_by.toISOString(),
            creationCutoff: row.creation_cutoff.toISOString(),
            expiresAt: row.expires_at.toISOString(),
            evidence: {
              observedAt: row.observed_at.toISOString(),
              allowanceCheckedAt: row.proposal_at.toISOString(),
              reference: row.id,
            },
            limits: { normal: 2, cleanup: 40 },
            headroom: row.headroom,
            steps: ["create-bucket", "verify-bucket"],
          };
        if (check.stage === "checking-provider")
          return {
            operation,
            stage: "checking-provider",
            reason: "reconciliation-in-progress",
            ownerProcedure: continuationProcedure,
          };
        const stopped = row.latest_retry_create_unresolved
          ? "unresolved-prior-write"
          : row.retry_closed_at
            ? "retry-capacity-exhausted"
            : row.phase === "stopped"
              ? row.proposal_at
                ? "preparation-changed"
                : "execution-stopped"
              : row.approve_by && row.approve_by <= row.now
                ? "proposal-expired"
                : row.proof?.kind === "create-cannot-complete"
                  ? "allowance-evidence-unqualified"
                  : row.id
                    ? "reconciliation-stopped"
                    : "reconciliation-required";
        return {
          operation,
          stage: "needs-attention",
          reason: stopped,
          ownerProcedure: continuationProcedure,
        };
      });
    },
  };

  return {
    ...ledger,
    expire: expireRetry,
    /** Lease one eligible Retry under the same delivery receipt and tenancy lock. */
    async claim(
      sql: BucketDatabase,
      leaseMs: number,
      mayCreate: boolean,
    ): Promise<BucketClaim | null> {
      await expireRetry(sql);
      const { rows } = await sql.query<BucketClaim>(
        `UPDATE berth_bucket.operation o SET lease = gen_random_uuid(),
          lease_until = LEAST(a.expires_at, clock_timestamp() + $5::integer * interval '1 millisecond')
          FROM berth_bucket.retry a, berth_bucket.plan p WHERE a.operation = o.id AND p.id = o.plan
            AND (p.tenancy, p.namespace, p.region, p.compartment) = ($1,$2,$3,$4)
            AND o.state = 'uncertain' AND o.retry_verified_at IS NULL AND o.verification_resolved_at IS NULL
            AND o.retry_closed_at IS NULL AND o.removed_at IS NULL
            AND (a.phase = 'created' OR ($6 AND a.phase = 'queued')) AND a.expires_at > clock_timestamp()
            AND (o.lease IS NULL OR o.lease_until <= clock_timestamp())
          RETURNING o.id AS operation, o.lease, a.id AS retry`,
        [...target, leaseMs, mayCreate],
      );
      return rows[0] ?? null;
    },
    /** Reserve the exact remaining step under the current lease and proof. */
    reserve(
      claim: BucketClaim,
      qualifies: QualifyCreation,
    ): Promise<BucketReservation | null> {
      return access.transaction(async (sql) => {
        if (!(await access.admissionOpen(sql))) return null;
        const row = await current(sql, claim.operation);
        if (
          !row ||
          row.id !== claim.retry ||
          (row.phase !== "queued" && row.phase !== "created")
        )
          return null;
        if (row.phase === "queued" && (await access.nameRefreshPending(sql))) {
          await sql.query(
            "UPDATE berth_bucket.operation SET lease = NULL, lease_until = NULL WHERE id = $1 AND lease = $2",
            [claim.operation, claim.lease],
          );
          return null;
        }
        const qualification =
          row.phase === "queued"
            ? await currentQualification(sql, row, qualifies)
            : null;
        const deadline =
          row.phase === "created"
            ? row.expires_at
            : qualification?.kind === "qualified" &&
                (row.scope === "original-window" ||
                  (row.headroom !== null &&
                    row.evidence_key === qualification.evidenceKey))
              ? new Date(
                  Math.min(
                    qualification.deadline,
                    row.creation_cutoff?.getTime() ?? 0,
                  ),
                )
              : null;
        const reserved = await sql.query<{
          id: string;
          action: "create" | "get";
          remaining: number;
        }>(
          `WITH valid AS (
            SELECT a.id, CASE WHEN a.phase = 'queued' THEN 'create' ELSE 'get' END AS action,
              LEAST(o.lease_until, $4::timestamptz) AS until
              FROM berth_bucket.operation o JOIN berth_bucket.retry a ON a.operation = o.id
                JOIN berth_bucket.request prior ON prior.id = a.source AND prior.operation = o.id
              WHERE o.id = $1 AND o.lease = $2 AND a.id = $3
                AND o.state = 'uncertain' AND o.retry_verified_at IS NULL AND o.verification_resolved_at IS NULL
                AND o.retry_closed_at IS NULL AND o.removed_at IS NULL
                AND a.phase IN ('queued','created') AND a.expires_at > clock_timestamp()
                AND $4::timestamptz > clock_timestamp() AND o.lease_until > clock_timestamp()
                AND prior.resolved_at IS NOT NULL AND a.proof->>'kind' = 'create-cannot-complete'
                AND a.proof->>'dispatch' = prior.id::text
                AND (a.scope = 'original-window' OR a.approved_at IS NOT NULL)
                AND NOT EXISTS (SELECT FROM berth_bucket.request q WHERE q.retry = a.id
                  AND q.action = (CASE WHEN a.phase = 'queued' THEN 'create' ELSE 'get' END))
                AND (a.phase = 'created' OR (o.provider_id IS NULL AND NOT EXISTS (
                  SELECT FROM berth_bucket.request newer WHERE newer.operation = o.id AND newer.action = 'create'
                    AND (newer.dispatched_at, newer.id) > (prior.dispatched_at, prior.id)
                ) AND NOT EXISTS (
                  SELECT FROM berth_bucket.request q WHERE q.operation = o.id AND q.action = 'create'
                    AND q.charged_at IS NULL AND q.resolved_at IS NULL)))
          ), step AS (
            UPDATE berth_bucket.retry a SET phase = CASE WHEN valid.action = 'create' THEN 'creating' ELSE a.phase END
              FROM valid WHERE a.id = valid.id RETURNING valid.action, valid.until
          ), lease AS (
            UPDATE berth_bucket.operation o SET lease_until = step.until FROM step WHERE o.id = $1
          ), reservation AS (
            INSERT INTO berth_bucket.request (operation, lease, action, retry, dispatched_at)
              SELECT $1, $2, step.action, $3, clock_timestamp() FROM step RETURNING id, action
          ) SELECT reservation.*, floor(extract(epoch FROM (step.until - transaction_timestamp())) * 1000)::int AS remaining
            FROM reservation CROSS JOIN step`,
          [claim.operation, claim.lease, claim.retry, deadline],
        );
        const request = reserved.rows[0];
        if (request)
          return {
            id: request.id,
            action: request.action,
            expectedId: row.provider_id,
            remainingMs: request.remaining,
            target: { ...scope, name: row.name, instance: row.instance },
          };
        // Qualification changed. Stop only this current, undispatched Retry.
        if (row.phase === "queued") {
          await sql.query(
            `UPDATE berth_bucket.retry a SET phase = 'stopped'
              FROM berth_bucket.operation o WHERE o.id = $1 AND o.lease = $2
              AND a.id = $3 AND a.operation = o.id AND a.phase = 'queued'
              AND o.lease_until > clock_timestamp()`,
            [claim.operation, claim.lease, claim.retry],
          );
        }
        await closeResolved(sql);
        return null;
      });
    },
    /** A stale executor may neither confirm an instance nor release the tenancy hold. */
    settle(
      claim: BucketClaim,
      request: BucketReservation,
      observation: BucketObservation | null,
    ) {
      return access.transaction(async (sql) => {
        const result = await sql.query(
          `WITH retained AS (
            UPDATE berth_bucket.retry a SET phase = CASE WHEN $5::text IS NULL THEN 'uncertain'
              WHEN q.action = 'create' THEN 'created' ELSE 'succeeded' END
              FROM berth_bucket.operation o, berth_bucket.request q, berth_bucket.plan p
              WHERE p.id = o.plan AND (p.tenancy, p.namespace, p.region, p.compartment) = ($6,$7,$8,$9)
                AND a.id = $3 AND a.operation = o.id AND o.id = $1
                AND o.lease = $2 AND o.lease_until > clock_timestamp() AND a.expires_at > clock_timestamp()
                AND o.verification_resolved_at IS NULL
                AND q.id = $4 AND q.operation = o.id AND q.retry = a.id AND q.lease = $2
                AND q.charged_at IS NULL AND q.resolved_at IS NULL
                AND (q.action = 'create' AND a.phase = 'creating' AND o.provider_id IS NULL
                  OR q.action = 'get' AND a.phase = 'created' AND ($5::text IS NULL OR $5 = o.provider_id))
              RETURNING a.phase
          )
          UPDATE berth_bucket.operation o SET lease = NULL, lease_until = NULL,
            retry_verified_at = CASE WHEN retained.phase = 'succeeded' THEN clock_timestamp() END,
            provider_id = COALESCE(o.provider_id, $5)
            FROM retained WHERE o.id = $1`,
          [
            claim.operation,
            claim.lease,
            claim.retry,
            request.id,
            observation?.id ?? null,
            ...target,
          ],
        );
        if (!result.rowCount) return false;
        if (observation)
          await sql.query(
            "UPDATE berth_bucket.request SET charged_at = clock_timestamp(), observation = $2 WHERE id = $1",
            [request.id, observation],
          );
        return true;
      });
    },
  };
}
