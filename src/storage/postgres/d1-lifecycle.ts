import type { Pool } from "pg";
import type { D1OwnedReceipt } from "../../application/d1/contract.ts";
import type {
  D1Claim,
  D1CorrelatedCreation,
  D1DeliveryLedger,
  D1FixtureEmptiness,
  D1History,
  D1InventoryEntry,
  D1LifecycleLedger,
  D1OwnerEvidenceIntake,
  D1OwnerRemovalEvidence,
  D1ReservedRequest,
} from "../../application/d1/lifecycle.ts";
import {
  isD1AccountId,
  isD1FixtureTimestamp,
  isD1Name,
  isD1Uuid,
} from "../../application/d1/validation.ts";

/** The installed fixture schema determines these projected PostgreSQL columns. */
interface OperationRow {
  id: string;
  provisioning_id: string | null;
  account_id: string;
  name: string;
  opens_at: Date;
  closes_at: Date;
  authorized_at: Date;
  request_limit: number;
  dispatch_id: string | null;
  outcome: D1History["outcome"];
  reason: string | null;
  settled_at: Date | null;
  acknowledged_at: Date | null;
  ownership: D1OwnedReceipt | null;
  create_evidence: D1CorrelatedCreation | null;
  emptiness: D1FixtureEmptiness | null;
  owner_evidence: D1OwnerRemovalEvidence | null;
}

/** Sample the database clock after competing owner intake or delivery releases the row lock. */
function lockOperation(
  operation: "berth_d1.operation" | "berth_d1.schedule_operation",
) {
  return `locked AS MATERIALIZED (
    SELECT id FROM ${operation} WHERE id = $1 FOR UPDATE
  ), decision AS MATERIALIZED (
    SELECT id AS locked_id, clock_timestamp() AS checked_at FROM locked
  )`;
}

/** Keep malformed approval inputs out of SQL and cap the entire fixture execution window. */
function validApproval(approval: {
  id: string;
  opensAt: string;
  closesAt: string;
  requestLimit: number;
}) {
  return (
    isD1Uuid(approval.id) &&
    isD1FixtureTimestamp(approval.opensAt) &&
    isD1FixtureTimestamp(approval.closesAt) &&
    approval.opensAt < approval.closesAt &&
    Date.parse(approval.closesAt) - Date.parse(approval.opensAt) <= 900_000 &&
    (approval.requestLimit === 2 || approval.requestLimit === 3)
  );
}

/** Keep dates and evidence alongside the two independent approval outcomes. */
function projectHistory(
  row: OperationRow & {
    requests: D1ReservedRequest[];
    expired: boolean;
    provisioning_ownership: D1OwnedReceipt | null;
  },
): D1History {
  const unresolved =
    row.outcome === "active" && (row.dispatch_id !== null || row.expired);
  return {
    id: row.id,
    instanceId: row.provisioning_id ?? row.id,
    action: row.provisioning_id === null ? "create" : "delete",
    accountId: row.account_id,
    name: row.name,
    opensAt: row.opens_at.toISOString(),
    closesAt: row.closes_at.toISOString(),
    authorizedAt: row.authorized_at.toISOString(),
    requestLimit: row.request_limit,
    dispatchId: row.dispatch_id,
    requests: row.requests,
    outcome: unresolved ? "needs-reconciliation" : row.outcome,
    reason: row.reason,
    needsAttention:
      !row.owner_evidence &&
      (unresolved || row.outcome === "needs-reconciliation"),
    settledAt: row.settled_at?.toISOString() ?? null,
    hostedDeletionAcknowledgedAt: row.acknowledged_at?.toISOString() ?? null,
    ownership: row.ownership ?? row.provisioning_ownership,
    emptiness: row.emptiness,
    createEvidence: row.create_evidence,
    ownerRemoval: row.owner_evidence,
  };
}

/** Use the same execution transactions with distinct, fixed PostgreSQL projections. */
function postgresD1Delivery(
  sql: Pick<Pool, "query">,
  scheduled: boolean,
): D1DeliveryLedger {
  const operation = scheduled
    ? "berth_d1.schedule_operation"
    : "berth_d1.operation";
  const ownerEvidenceColumn = scheduled
    ? "owner_removal_recorded"
    : "owner_evidence";
  const ownerEvidenceAbsent = scheduled
    ? "owner_removal_recorded IS FALSE"
    : "owner_evidence IS NULL";
  const identityCheck = scheduled
    ? `AND current_user = 'berth_d1_scheduler' AND session_user = current_user
       AND NOT pg_catalog.pg_has_role('berth_d1_executor', 'MEMBER')
       AND NOT pg_catalog.pg_has_role('berth_d1_owner_evidence', 'MEMBER')
       AND NOT pg_catalog.has_any_column_privilege('berth_d1.operation', 'SELECT,INSERT,UPDATE')
       AND NOT pg_catalog.has_any_column_privilege('berth_d1.schedule_operation', 'INSERT')
       AND NOT pg_catalog.has_function_privilege('berth_d1.record_owner_removal(jsonb)', 'EXECUTE')`
    : "";
  return {
    /** Atomically fence a native occurrence and issue or resume the sole dispatch epoch. */
    async begin(id, delivery) {
      if (
        !isD1Uuid(id) ||
        scheduled !== (delivery !== undefined) ||
        (delivery &&
          (!/^[0-9a-f]{64}$/.test(delivery.hash) ||
            !isD1FixtureTimestamp(delivery.scheduledAt)))
      )
        return null;
      const {
        rows: [row],
      } = await sql.query<
        Pick<
          OperationRow,
          | "account_id"
          | "name"
          | "provisioning_id"
          | "emptiness"
          | "acknowledged_at"
        > & {
          dispatch_id: string;
          remaining_ms: number;
          provisioning_ownership: D1OwnedReceipt | null;
        }
      >(
        // Read eligibility from the locked row version, which can differ from
        // the statement snapshot after waiting on the old version of the row.
        // Return the statement-start budget because the caller subtracts the
        // full query round trip, including the lock wait.
        `WITH locked AS MATERIALIZED (
           SELECT id, provisioning_id, opens_at, closes_at, authorized_at, outcome,
             ${ownerEvidenceColumn}, emptiness, dispatch_id, acknowledged_at, request_count, request_limit
           FROM ${operation} WHERE id = $1
             ${identityCheck}
           FOR UPDATE
         ), decision AS MATERIALIZED (
           SELECT locked.*, clock_timestamp() AS checked_at FROM locked
         ), eligible AS MATERIALIZED (
           SELECT d.id, p.ownership AS provisioning_ownership
           FROM decision d LEFT JOIN ${operation} p ON p.id = d.provisioning_id
           WHERE d.outcome = 'active' AND d.${ownerEvidenceAbsent}
             AND d.checked_at >= d.opens_at AND d.checked_at <= d.closes_at - interval '1 millisecond'
             AND (d.provisioning_id IS NULL OR (d.emptiness IS NOT NULL AND p.ownership IS NOT NULL))
             AND (d.dispatch_id IS NULL OR (d.provisioning_id IS NOT NULL AND d.acknowledged_at IS NOT NULL
               AND d.request_count = 2 AND d.request_count < d.request_limit))
             AND ($2::text IS NULL OR (
               $3::timestamptz >= greatest(d.opens_at, d.authorized_at)
               AND $3::timestamptz <= d.checked_at
               AND $3::timestamptz >= d.checked_at - interval '5 minutes'))
         ), receipt AS (
           INSERT INTO berth_d1.schedule_receipt (delivery_hash, operation_id, scheduled_at)
           SELECT $2, id, $3 FROM eligible WHERE $2::text IS NOT NULL
           ON CONFLICT DO NOTHING
           RETURNING operation_id
         ), claim AS (
           UPDATE ${operation} AS o SET dispatch_id = coalesce(o.dispatch_id, gen_random_uuid())
           FROM eligible LEFT JOIN receipt ON receipt.operation_id = eligible.id
           WHERE o.id = eligible.id AND ($2::text IS NULL OR receipt.operation_id IS NOT NULL)
           RETURNING o.account_id, o.name, o.provisioning_id, o.dispatch_id, o.emptiness,
             o.acknowledged_at, o.closes_at, eligible.provisioning_ownership
         )
         SELECT claim.*, floor(extract(epoch FROM (claim.closes_at - statement_timestamp())) * 1000)::integer AS remaining_ms
         FROM claim`,
        [id, delivery?.hash ?? null, delivery?.scheduledAt ?? null],
      );
      if (!row || row.remaining_ms < 1) return null;
      let action: D1Claim["action"] = {
        kind: "create",
        allowance: {
          accountId: row.account_id,
          plan: "free",
          expectedName: row.name,
        },
      };
      if (row.provisioning_id !== null) {
        if (!row.emptiness || !row.provisioning_ownership) return null;
        action = row.acknowledged_at
          ? { kind: "verify-delete", ownership: row.provisioning_ownership }
          : {
              kind: "delete",
              ownership: row.provisioning_ownership,
              proof: row.emptiness,
            };
      }
      return {
        id,
        dispatchId: row.dispatch_id,
        remainingMilliseconds: row.remaining_ms,
        action,
      };
    },

    /** Charge the exact outgoing request before I/O while expiry, accounting and duplicate checks share a row lock. */
    async reserve(claim, kind) {
      const { rowCount } = await sql.query(
        `WITH ${lockOperation(operation)}, charge AS (
           UPDATE ${operation} SET request_count = request_count + 1
           FROM decision
           WHERE id = locked_id AND dispatch_id = $2 AND ${ownerEvidenceAbsent} AND request_count < request_limit
             AND CASE WHEN $3 = 'reconcile-get' THEN
               provisioning_id IS NULL AND outcome IN ('active', 'needs-reconciliation')
               AND request_count = 2 AND checked_at < closes_at + interval '1 hour'
             ELSE outcome = 'active' AND checked_at >= opens_at AND checked_at < closes_at
               AND request_count = CASE WHEN provisioning_id IS NULL THEN
                 CASE $3 WHEN 'inventory' THEN 0 WHEN 'create' THEN 1 END
               ELSE CASE $3 WHEN 'get' THEN 0 WHEN 'delete' THEN 1
                 WHEN 'inventory' THEN CASE WHEN acknowledged_at IS NOT NULL THEN 2 END END END
             END
           RETURNING id, request_count, checked_at
         )
         INSERT INTO berth_d1.request (operation_id, ordinal, kind, reserved_at)
         SELECT id, request_count, $3, checked_at FROM charge`,
        [claim.id, claim.dispatchId, kind],
      );
      return rowCount === 1;
    },

    /** A later authenticated listing can verify removal only after a scoped DELETE acknowledgment. */
    async acknowledgeDelete(claim) {
      const { rowCount } = await sql.query(
        `WITH ${lockOperation(operation)}
         UPDATE ${operation} SET acknowledged_at = checked_at
         FROM decision
         WHERE id = locked_id AND dispatch_id = $2 AND provisioning_id IS NOT NULL
           AND outcome = 'active' AND acknowledged_at IS NULL AND ${ownerEvidenceAbsent}
           AND request_count = 2 AND checked_at < closes_at`,
        [claim.id, claim.dispatchId],
      );
      return rowCount === 1;
    },

    /** Discard expired or superseded callbacks rather than replacing newer durable evidence. */
    async settle(claim, result) {
      await sql.query(
        `WITH ${lockOperation(operation)}
         UPDATE ${operation} SET outcome = $3, reason = $4, ownership = $5, settled_at = checked_at
         FROM decision
         WHERE id = locked_id AND dispatch_id = $2 AND outcome = 'active' AND ${ownerEvidenceAbsent}
           AND checked_at < closes_at
           AND ($3 <> 'succeeded' OR CASE WHEN provisioning_id IS NULL THEN
             request_count >= 2 AND $5::jsonb->>'source' = 'create-response'
               AND $5::jsonb->>'accountId' = account_id AND $5::jsonb->>'name' = name
               AND $5::jsonb->>'uuid' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
             ELSE request_count = 3 AND acknowledged_at IS NOT NULL END)`,
        [
          claim.id,
          claim.dispatchId,
          result.outcome,
          result.reason,
          result.ownership ?? null,
        ],
      );
    },
  };
}

/** Bind native deliveries to the execution-only PostgreSQL login. */
export function postgresD1ScheduleLedger(
  sql: Pick<Pool, "query">,
): D1DeliveryLedger {
  return postgresD1Delivery(sql, true);
}

/** Keep each ledger action in one transaction. The caller owns the dedicated executor connection. */
export function postgresD1Ledger(sql: Pick<Pool, "query">): D1LifecycleLedger {
  return {
    ...postgresD1Delivery(sql, false),
    /** Approval is immutable and a second provisioning ID cannot take over the fixture. */
    async authorizeProvisioning(approval) {
      if (
        !validApproval(approval) ||
        !isD1AccountId(approval.accountId) ||
        !isD1Name(approval.name) ||
        approval.allowance?.accountId !== approval.accountId ||
        approval.allowance.plan !== "free" ||
        (approval.allowance.expectedName !== undefined &&
          approval.allowance.expectedName !== approval.name)
      )
        return false;
      const { rowCount } = await sql.query(
        `INSERT INTO berth_d1.operation (id, account_id, name, opens_at, closes_at, request_limit)
         SELECT $1, $2, $3, $4, $5, $6 WHERE $5::timestamptz > clock_timestamp()
         ON CONFLICT DO NOTHING`,
        [
          approval.id,
          approval.accountId,
          approval.name,
          approval.opensAt,
          approval.closesAt,
          approval.requestLimit,
        ],
      );
      return rowCount === 1;
    },

    /** A separate DELETE operation can only be authorized against an exact owned identity. */
    async authorizeTeardown(approval) {
      const { proof } = approval;
      if (
        !validApproval(approval) ||
        !isD1Uuid(approval.instanceId) ||
        approval.id === approval.instanceId ||
        proof?.source !== "synthetic-fixture" ||
        proof.empty !== true ||
        proof.writeExcluded !== true ||
        !isD1FixtureTimestamp(proof.observedAt) ||
        !isD1FixtureTimestamp(proof.writeExcludedUntil) ||
        proof.writeExcludedUntil < approval.closesAt ||
        approval.requestLimit !== 3
      )
        return false;
      const { rowCount } = await sql.query(
        `INSERT INTO berth_d1.operation
          (id, provisioning_id, account_id, name, opens_at, closes_at, request_limit, emptiness)
         SELECT $1, p.id, p.account_id, p.name, $3, $4, $5, $6 FROM berth_d1.operation p
         WHERE p.id = $2 AND p.provisioning_id IS NULL AND p.outcome = 'succeeded'
          AND clock_timestamp() < $4::timestamptz AND ($6::jsonb->>'observedAt')::timestamptz <= clock_timestamp()
          AND ($6::jsonb->>'observedAt')::timestamptz >= date_trunc('milliseconds', p.settled_at)
          AND $6::jsonb->'target' = p.ownership - 'source'
         ON CONFLICT DO NOTHING`,
        [
          approval.id,
          approval.instanceId,
          approval.opensAt,
          approval.closesAt,
          approval.requestLimit,
          proof,
        ],
      );
      return rowCount === 1;
    },

    /** Bind the confirmed UUID to the original reserved CREATE and reject any superseded settlement. */
    async confirmCreation(proof) {
      const { rowCount } = await sql.query(
        `WITH ${lockOperation("berth_d1.operation")}
         UPDATE berth_d1.operation AS o
           SET outcome = 'succeeded', reason = 'synthetic-correlated-create', settled_at = checked_at,
               ownership = ($3::jsonb->'target') || jsonb_build_object('source', 'synthetic-correlated-create'),
               create_evidence = $3
         FROM decision
         WHERE o.id = locked_id AND o.dispatch_id = $2 AND o.provisioning_id IS NULL
           AND o.outcome IN ('active', 'needs-reconciliation') AND o.request_count = 3
           AND checked_at < o.closes_at + interval '1 hour'
           AND $3::jsonb->'target'->>'accountId' = o.account_id AND $3::jsonb->'target'->>'name' = o.name
           AND ($3::jsonb->>'observedAt')::timestamptz BETWEEN
             (SELECT date_trunc('milliseconds', reserved_at) FROM berth_d1.request
              WHERE operation_id = o.id AND kind = 'create') AND checked_at`,
        [proof.operationId, proof.dispatchId, proof],
      );
      return rowCount === 1;
    },

    /** Read the operation projection and request ledger from one snapshot. */
    async history(id) {
      if (!isD1Uuid(id)) return null;
      const {
        rows: [row],
      } = await sql.query<Parameters<typeof projectHistory>[0]>(
        `SELECT o.*, p.ownership AS provisioning_ownership, clock_timestamp() >= o.closes_at AS expired,
           coalesce((SELECT jsonb_agg(jsonb_build_object('kind', r.kind,
             'reservedAt', to_char(r.reserved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
             ORDER BY r.ordinal) FROM berth_d1.request r WHERE r.operation_id = o.id), '[]'::jsonb) AS requests
         FROM berth_d1.operation o LEFT JOIN berth_d1.operation p ON p.id = o.provisioning_id
         WHERE o.id = $1`,
        [id],
      );
      return row ? projectHistory(row) : null;
    },

    /** Report confirmed presence or a pending CREATE until teardown has verified exact removal. */
    async inventory() {
      const { rows } = await sql.query<D1InventoryEntry>(
        `SELECT p.id AS "instanceId",
           CASE WHEN p.ownership IS NOT NULL AND (t.id IS NULL OR t.dispatch_id IS NULL)
             THEN 'verified' ELSE 'uncertain' END AS presence,
           jsonb_build_object('accountId', p.account_id, 'name', p.name, 'uuid', p.ownership->>'uuid') AS target
         FROM berth_d1.operation p LEFT JOIN berth_d1.operation t ON t.provisioning_id = p.id
         WHERE p.provisioning_id IS NULL AND (p.outcome <> 'failed' AND EXISTS (
           SELECT FROM berth_d1.request WHERE operation_id = p.id AND kind = 'create'
         )) AND t.outcome IS DISTINCT FROM 'succeeded' AND t.owner_evidence IS NULL`,
      );
      return rows;
    },
  };
}

/** Submit evidence through the independent owner's sole database capability. */
export function postgresD1OwnerEvidence(
  sql: Pick<Pool, "query">,
): D1OwnerEvidenceIntake {
  return {
    /** Keep the scope and conflict checks inside the database grant boundary. */
    async recordRemoval(evidence) {
      const {
        rows: [row],
      } = await sql.query<{
        result: Awaited<ReturnType<D1OwnerEvidenceIntake["recordRemoval"]>>;
      }>("SELECT berth_d1.record_owner_removal($1::jsonb) AS result", [
        JSON.stringify(evidence) ?? null,
      ]);
      return row?.result ?? "rejected";
    },
  };
}
