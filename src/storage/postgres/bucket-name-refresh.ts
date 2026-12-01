import { usagePeriod } from "../../../contracts/oci-storage.ts";
import {
  type NameRefreshDispatch,
  type NameRefreshGap,
  type NameRefreshLedger,
  type NameRefreshMode,
  type NameRefreshRejection,
  type NameRefreshScope,
  type NameRefreshStatus,
  nameRefreshWindowMs,
  type QualifyNameRefresh,
} from "../../application/bucket-name-refresh/contract.ts";
import {
  bucketEvidenceAgeMs,
  type RequestActivity,
} from "../../application/bucket-review/contract.ts";
import type { BucketDatabase } from "./bucket-retry.ts";

/** Share the managed bucket transaction and request view for every accepted refresh. */
interface NameRefreshAccess {
  transaction<T>(work: (sql: BucketDatabase) => Promise<T>): Promise<T>;
  readOnly<T>(work: (sql: BucketDatabase) => Promise<T>): Promise<T>;
  activity(
    sql: BucketDatabase,
    now: number,
    exclude?: string,
  ): Promise<RequestActivity>;
}

/** Retain progress, coverage and the oldest validated provider receipt. */
interface AttemptRow {
  id: string;
  mode: NameRefreshMode;
  phase: NonNullable<NameRefreshStatus["attempt"]>["phase"];
  accepted_at: Date;
  expires_at: Date;
  period_start: Date;
  observed_at: Date | null;
  gap: NameRefreshGap | null;
  compartments: string[] | null;
  covered: number;
  names: string[] | null;
  dispatches: number;
  pending_deadline: Date | null;
}

/** Read the same PostgreSQL clock used to constrain execution. */
async function databaseTime(sql: BucketDatabase): Promise<number> {
  const { rows } = await sql.query<{ now: Date }>(
    "SELECT clock_timestamp() AS now",
  );
  const now = rows[0]?.now.getTime();
  if (now === undefined) throw Error("Missing database timestamp");
  return now;
}

/** Project the attempt cutoff or an abandoned in-flight request. */
function expiry(row: AttemptRow, now: number): NameRefreshGap | null {
  if (row.phase !== "pending") return null;
  if (row.period_start.toISOString() !== usagePeriod(now).periodStart)
    return "period-ended";
  if (row.expires_at.getTime() <= now) return "expired";
  if (row.pending_deadline && row.pending_deadline.getTime() <= now)
    return "provider-timeout";
  return null;
}

/** Wire durable refresh state into the same tenancy ledger as provisioning. */
export function postgresBucketNameRefresh(
  scope: NameRefreshScope,
  access: NameRefreshAccess,
  dispatchWindowMs: number,
): NameRefreshLedger {
  const scopeValues = [scope.tenancy, scope.region, scope.namespace];
  const scoped = "(tenancy, region, namespace) = ($1, $2, $3)";
  const projection = `a.id, a.mode, a.phase, a.accepted_at, a.expires_at,
    a.period_start, a.observed_at, a.gap, a.compartments, a.covered,
    (SELECT count(*)::int FROM berth_bucket.name_refresh_request WHERE attempt = a.id) AS dispatches,
    (SELECT deadline FROM berth_bucket.name_refresh_request WHERE attempt = a.id
      AND settled_at IS NULL) AS pending_deadline`;

  /** Fetch the indexed latest attempt or replay an attempt in this configured scope. */
  async function current(
    sql: BucketDatabase,
    id?: string,
    includeNames = false,
  ) {
    const { rows } = await sql.query<AttemptRow>(
      `SELECT ${projection}${includeNames ? ", a.names" : ""}
      FROM berth_bucket.name_refresh a WHERE ${scoped} AND ($4::uuid IS NULL OR id = $4)
        ORDER BY ordinal DESC LIMIT 1`,
      [...scopeValues, id ?? null],
    );
    return rows[0] ?? null;
  }

  /** Release partial names and holds while keeping every committed request. */
  async function incomplete(
    sql: BucketDatabase,
    id: string,
    gap: NameRefreshGap,
  ) {
    await sql.query(
      `UPDATE berth_bucket.name_refresh SET phase = 'incomplete', gap = $2, names = NULL
        WHERE id = $1 AND phase = 'pending'`,
      [id, gap],
    );
    return "incomplete" as const;
  }

  /** Settle by the database cutoff even if a provider or delivery never returns. */
  async function expire(
    sql: BucketDatabase,
    row: AttemptRow | null,
    now: number,
  ) {
    const gap = row && expiry(row, now);
    if (gap && row) await incomplete(sql, row.id, gap);
    return gap;
  }

  /** Refresh saved evidence and confirm its deadline against the latest database time. */
  async function checkEligibility(
    sql: BucketDatabase,
    qualifies: QualifyNameRefresh,
    mode: NameRefreshMode,
    now: number,
    required: number,
    exclude?: string,
  ) {
    const result = await qualifies(
      mode,
      now,
      await access.activity(sql, now, exclude),
      required,
    );
    const checkedAt = await databaseTime(sql);
    const reason =
      typeof result === "string"
        ? result
        : checkedAt >= result
          ? "headroom-stale"
          : null;
    return { checkedAt, reason } as const;
  }

  /** The single monthly diagnostic slot can be reused only by its original attempt. */
  async function diagnosticSpent(
    sql: BucketDatabase,
    periodStart: string,
    attempt: string | null,
  ) {
    const result = await sql.query(
      `SELECT 1 FROM berth_bucket.name_refresh_diagnostic
        WHERE tenancy = $1 AND period_start = $2 AND attempt IS DISTINCT FROM $3::uuid`,
      [scope.tenancy, periodStart, attempt],
    );
    return result.rowCount !== 0;
  }

  return {
    /** Replay a start receipt before checking current headroom for a new attempt. */
    start(requestId, mode, qualifies) {
      return access.transaction(async (sql) => {
        const now = await databaseTime(sql);
        const latest = await current(sql);
        const expired = await expire(sql, latest, now);
        const { rows: replay } = await sql.query<{
          attempt: string | null;
          reason: NameRefreshRejection | null;
        }>(
          `SELECT attempt, reason FROM berth_bucket.name_refresh_start
          WHERE ${scoped} AND request_id = $4`,
          [...scopeValues, requestId],
        );
        const saved = replay[0];
        if (saved?.attempt) return { kind: "accepted", id: saved.attempt };
        if (saved?.reason) return { kind: "rejected", reason: saved.reason };
        let id = latest?.phase === "pending" && !expired ? latest.id : null;
        let reason: NameRefreshRejection | null = null;
        if (!id) {
          const eligibility = await checkEligibility(
            sql,
            qualifies,
            mode,
            now,
            1,
          );
          reason = eligibility.reason;
          const { periodStart, periodEnd } = usagePeriod(now);
          if (
            !reason &&
            mode === "diagnostic" &&
            (await diagnosticSpent(sql, periodStart, null))
          )
            reason = "diagnostic-limit-reached";
          if (!reason) {
            const accepted = eligibility.checkedAt;
            const cutoff = Math.min(
              accepted + nameRefreshWindowMs,
              Date.parse(periodEnd),
            );
            if (cutoff <= accepted) reason = "headroom-stale";
            else {
              const { rows } = await sql.query<{ id: string }>(
                `INSERT INTO berth_bucket.name_refresh (tenancy, region, namespace, mode, accepted_at, expires_at, period_start)
                  VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
                [
                  ...scopeValues,
                  mode,
                  new Date(accepted),
                  new Date(cutoff),
                  periodStart,
                ],
              );
              id = rows[0]?.id ?? null;
            }
          }
        }
        await sql.query(
          `INSERT INTO berth_bucket.name_refresh_start (tenancy, region, namespace, request_id, attempt, reason)
            VALUES ($1, $2, $3, $4, $5, $6)`,
          [...scopeValues, requestId, id, reason],
        );
        if (id) return { kind: "accepted", id };
        if (!reason) throw Error("Missing name refresh admission result");
        return { kind: "rejected", reason };
      });
    },
    /** Report the saved attempt and last complete time without acquiring a write lock. */
    status(id) {
      return access.readOnly(async (sql): Promise<NameRefreshStatus> => {
        const now = await databaseTime(sql);
        const row = await current(sql, id);
        const expired = row && expiry(row, now);
        const last = await sql.query<{ observed_at: Date }>(
          `SELECT observed_at FROM berth_bucket.name_refresh
            WHERE ${scoped} AND phase = 'complete' ORDER BY ordinal DESC LIMIT 1`,
          scopeValues,
        );
        return {
          attempt: row
            ? {
                id: row.id,
                mode: row.mode,
                phase: expired ? "incomplete" : row.phase,
                acceptedAt: row.accepted_at.toISOString(),
                expiresAt: row.expires_at.toISOString(),
                dispatches: row.dispatches,
                required: row.compartments?.length ?? null,
                covered: row.covered,
                observedAt:
                  row.phase === "complete"
                    ? (row.observed_at?.toISOString() ?? null)
                    : null,
                gap: expired ?? row.gap,
              }
            : null,
          lastCompleteAt: last.rows[0]?.observed_at.toISOString() ?? null,
        };
      });
    },
    /** Fence all delivery IDs and commit one possible send before granting provider access. */
    reserve(delivery, qualifies) {
      return access.transaction(async (sql) => {
        const now = await databaseTime(sql);
        const row = await current(sql);
        const expired = await expire(sql, row, now);
        const admitted = await sql.query(
          `INSERT INTO berth_bucket.name_refresh_delivery (tenancy, id)
            VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [scope.tenancy, delivery],
        );
        if (admitted.rowCount !== 1 || !row || row.phase !== "pending")
          return "idle";
        if (expired) return "incomplete";
        if (row.pending_deadline !== null) return "idle";
        const compartment = row.compartments?.[row.covered] ?? null;
        const required = row.compartments
          ? row.compartments.length - row.covered
          : 1;
        const { checkedAt: dispatchedAt, reason } = await checkEligibility(
          sql,
          qualifies,
          row.mode,
          now,
          required,
          row.id,
        );
        if (await expire(sql, row, dispatchedAt)) return "incomplete";
        if (reason) return incomplete(sql, row.id, reason);
        if (row.mode === "diagnostic" && row.dispatches === 0) {
          const slot = await sql.query(
            `INSERT INTO berth_bucket.name_refresh_diagnostic (tenancy, period_start, attempt)
              VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [scope.tenancy, row.period_start, row.id],
          );
          if (slot.rowCount !== 1)
            return incomplete(sql, row.id, "diagnostic-limit-reached");
        }
        const remainingMs = Math.min(
          dispatchWindowMs,
          row.expires_at.getTime() - dispatchedAt,
        );
        const request = await sql.query<{ id: string }>(
          `INSERT INTO berth_bucket.name_refresh_request (attempt, step, compartment, dispatched_at, deadline)
            VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [
            row.id,
            row.dispatches,
            compartment,
            new Date(dispatchedAt),
            new Date(dispatchedAt + remainingMs),
          ],
        );
        const id = request.rows[0]?.id;
        if (!id) throw Error("Missing name refresh dispatch");
        return { id, attempt: row.id, compartment, remainingMs };
      });
    },
    /** Record validated receipt metadata and advance only the matching, unexpired attempt. */
    settle(dispatch: NameRefreshDispatch, result, qualifies) {
      return access.transaction(async (sql) => {
        const now = await databaseTime(sql);
        const row = await current(sql, dispatch.attempt, true);
        if (row?.phase !== "pending") return "idle";
        if (await expire(sql, row, now)) return "incomplete";
        const request = await sql.query<{ dispatched_at: Date }>(
          `SELECT dispatched_at FROM berth_bucket.name_refresh_request
            WHERE id = $1 AND attempt = $2 AND settled_at IS NULL
              AND compartment IS NOT DISTINCT FROM $3::text`,
          [dispatch.id, dispatch.attempt, dispatch.compartment],
        );
        const sent = request.rows[0]?.dispatched_at.getTime();
        if (sent === undefined) return "idle";
        if (result.kind === "incomplete") {
          await sql.query(
            "UPDATE berth_bucket.name_refresh_request SET settled_at = $2 WHERE id = $1",
            [dispatch.id, new Date(now)],
          );
          return incomplete(sql, row.id, result.gap);
        }
        const observed = Date.parse(result.receipt.observedAt);
        if (observed < sent || observed > now)
          return incomplete(sql, row.id, "invalid-reply");
        const observation = new Date(
          Math.min(observed, row.observed_at?.getTime() ?? observed),
        );
        await sql.query(
          `UPDATE berth_bucket.name_refresh_request SET
            settled_at = $2, charged_at = $2, receipt = $3 WHERE id = $1`,
          [dispatch.id, new Date(now), result.receipt],
        );
        if (result.kind === "discovery") {
          const { checkedAt, reason } = await checkEligibility(
            sql,
            qualifies,
            row.mode,
            now,
            result.compartments.length,
            row.id,
          );
          if (await expire(sql, { ...row, pending_deadline: null }, checkedAt))
            return "incomplete";
          if (reason) return incomplete(sql, row.id, reason);
          const held = await sql.query(
            `UPDATE berth_bucket.name_refresh SET compartments = $2, observed_at = $3, names = '[]'::jsonb
              WHERE id = $1 AND expires_at > clock_timestamp()`,
            [row.id, result.compartments, observation],
          );
          if (held.rowCount !== 1) {
            await expire(
              sql,
              { ...row, pending_deadline: null },
              await databaseTime(sql),
            );
            return "incomplete";
          }
          return "pending";
        }
        const names = new Set(row.names);
        for (const name of result.names) {
          if (names.has(name)) return incomplete(sql, row.id, "invalid-reply");
          names.add(name);
        }
        const complete = row.covered + 1 === row.compartments?.length;
        const recorded = await sql.query(
          `UPDATE berth_bucket.name_refresh SET
            covered = covered + 1, names = $2, observed_at = $3, phase = $4
            WHERE id = $1 AND expires_at > clock_timestamp()`,
          [
            row.id,
            JSON.stringify([...names]),
            observation,
            complete ? "complete" : "pending",
          ],
        );
        if (recorded.rowCount !== 1) {
          await expire(
            sql,
            { ...row, pending_deadline: null },
            await databaseTime(sql),
          );
          return "incomplete";
        }
        if (complete)
          await sql.query(
            `UPDATE berth_bucket.name_refresh SET names = NULL
            WHERE ${scoped} AND id <> $4 AND phase = 'complete' AND names IS NOT NULL`,
            [...scopeValues, row.id],
          );
        return complete ? "complete" : "pending";
      });
    },
    /** Project one name decision from the latest complete evidence within its freshness window. */
    observe(name) {
      return access.readOnly(async (sql) => {
        const now = await databaseTime(sql);
        const { rows } = await sql.query<{
          id: string;
          observed_at: Date;
          collision: boolean;
        }>(
          `WITH latest AS (
            SELECT id, phase, observed_at, names FROM berth_bucket.name_refresh
            WHERE ${scoped} ORDER BY ordinal DESC LIMIT 1
          )
          SELECT id, observed_at, names ? $4 AS collision FROM latest
            WHERE phase = 'complete' AND names IS NOT NULL AND observed_at <= $5 AND observed_at > $6`,
          [
            ...scopeValues,
            name,
            new Date(now),
            new Date(now - bucketEvidenceAgeMs),
          ],
        );
        const evidence = rows[0];
        return evidence
          ? {
              kind: evidence.collision ? "collision" : "available",
              observedAt: evidence.observed_at.toISOString(),
              refreshId: evidence.id,
            }
          : null;
      });
    },
  };
}

/** Project tenant-wide listing holds and possible Object Storage charges, including older unresolved dispatches. */
export async function nameRefreshActivity(
  sql: BucketDatabase,
  tenancy: string,
  now: number,
  periodStart: string,
  exclude: string | null,
): Promise<Pick<RequestActivity, "activeReserves" | "dispatches">> {
  const active = await sql.query<{ id: string; requests: number }>(
    `SELECT a.id, cardinality(a.compartments) AS requests FROM berth_bucket.name_refresh a
      WHERE a.tenancy = $1 AND a.phase = 'pending' AND a.expires_at > $2
        AND a.id IS DISTINCT FROM $3::uuid AND a.compartments IS NOT NULL
        AND NOT EXISTS (SELECT FROM berth_bucket.name_refresh_request r
          WHERE r.attempt = a.id AND r.settled_at IS NULL AND r.deadline <= $2)
      LIMIT 100001`,
    [tenancy, new Date(now), exclude],
  );
  const billed = await sql.query<{
    id: string;
    attempt: string;
    dispatched_at: Date;
    charged_at: Date | null;
  }>(
    `SELECT r.id, r.attempt, r.dispatched_at, r.charged_at FROM berth_bucket.name_refresh_request r
      JOIN berth_bucket.name_refresh a ON a.id = r.attempt
      WHERE a.tenancy = $1 AND r.compartment IS NOT NULL
        AND (r.charged_at IS NULL OR r.charged_at >= $2 OR r.attempt = ANY($3::uuid[]))
      LIMIT 100001`,
    [tenancy, periodStart, active.rows.map(({ id }) => id)],
  );
  return {
    activeReserves: active.rows.map((row) => ({ ...row, kind: "other" })),
    dispatches: billed.rows.map((row) => ({
      id: row.id,
      reserve: row.attempt,
      dispatchedAt: row.dispatched_at.toISOString(),
      chargedAt: row.charged_at?.toISOString() ?? null,
    })),
  };
}

/** Managed writes settle projected refresh expiries while holding the same tenancy lock. */
export async function persistExpiredNameRefreshes(
  sql: BucketDatabase,
  tenancy: string,
): Promise<void> {
  const now = await databaseTime(sql);
  await sql.query(
    `UPDATE berth_bucket.name_refresh a SET phase = 'incomplete', names = NULL,
       gap = CASE WHEN period_start <> $3 THEN 'period-ended'
                  WHEN expires_at <= $2 THEN 'expired' ELSE 'provider-timeout' END
      WHERE a.tenancy = $1 AND a.phase = 'pending'
        AND (a.expires_at <= $2 OR a.period_start <> $3 OR EXISTS (
          SELECT FROM berth_bucket.name_refresh_request r WHERE r.attempt = a.id
            AND r.settled_at IS NULL AND r.deadline <= $2))`,
    [tenancy, new Date(now), usagePeriod(now).periodStart],
  );
}
