import type {
  InventoryInstance,
  VerificationUncertainty,
} from "../../../contracts/inventory.ts";
import type {
  BucketScope,
  BucketVerificationLedger,
  QualifyBucketVerification,
} from "../../application/bucket-provisioning/contract.ts";
import type { BucketDatabase } from "./bucket-retry.ts";

const readMs = 2000;
const cooldownMs = 5000;

/** Check that the saved instance has no live provisioning write or Retry read to supersede. */
export const bucketCanObserve = `o.state IN ('uncertain','succeeded')
  AND o.removed_at IS NULL AND o.retry_closed_at IS NULL
  AND NOT EXISTS (SELECT FROM berth_bucket.teardown t WHERE t.provisioning = o.id
    AND t.state IN ('queued','checking','deleting','verifying','removal-unconfirmed'))
  AND (o.lease_until IS NULL OR o.lease_until <= clock_timestamp())
  AND NOT EXISTS (
    SELECT FROM berth_bucket.retry a WHERE a.operation = o.id
      AND (a.phase IN ('queued','creating','created') AND a.expires_at > clock_timestamp()
        OR a.proof IS NULL AND a.deadline > clock_timestamp())
  )`;

const boundScope =
  "(p.tenancy, p.namespace, p.region, p.compartment) = ($2,$3,$4,$5)";

/** Reserve one read at a time per tenancy, then fence and append the exact dated result. */
export function postgresBucketVerification(
  scope: BucketScope,
  transaction: <T>(work: (sql: BucketDatabase) => Promise<T>) => Promise<T>,
  qualify: (
    sql: BucketDatabase,
    name: string,
    now: number,
    qualifies: QualifyBucketVerification,
  ) => Promise<number | null>,
  project: (
    sql: BucketDatabase,
    instance: string,
  ) => Promise<InventoryInstance | null>,
): BucketVerificationLedger {
  const scopeValues = [
    scope.tenancy,
    scope.namespace,
    scope.region,
    scope.compartment,
  ];
  return {
    /** Throttle repeated attempts and reserve under the same lock as provisioning and Retry. */
    begin(instance, qualifies) {
      return transaction(async (sql) => {
        const selected = await sql.query<{
          id: string;
          name: string;
          provider_id: string | null;
          now: Date;
        }>(
          `WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS now)
            SELECT o.id, o.name, o.provider_id, checked.now
            FROM berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan, checked
            WHERE o.instance = $1 AND ${boundScope} AND ${bucketCanObserve}
            AND NOT EXISTS (
              SELECT FROM berth_bucket.verification v JOIN berth_bucket.operation prior ON prior.id = v.operation
              WHERE prior.tenancy = p.tenancy AND (
                v.settled_at IS NULL AND v.deadline > checked.now
                OR v.operation = o.id AND v.started_at > checked.now - $6::int * interval '1 millisecond'
              )
            )`,
          [instance, ...scopeValues, cooldownMs],
        );
        const row = selected.rows[0];
        if (!row) return null;
        const deadline = await qualify(
          sql,
          row.name,
          row.now.getTime(),
          qualifies,
        );
        if (deadline === null) return null;
        const reserved = await sql.query<{ id: string; remaining: number }>(
          `WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS now)
            INSERT INTO berth_bucket.verification (operation, started_at, deadline)
            SELECT $1, now, LEAST(now + $2::int * interval '1 millisecond', $3) FROM checked
            WHERE now < $3 AND now < $4::timestamptz + $2::int * interval '1 millisecond'
            RETURNING id, floor(extract(epoch FROM (deadline - started_at)) * 1000)::int AS remaining`,
          [row.id, readMs, new Date(deadline), row.now],
        );
        const read = reserved.rows[0];
        return read
          ? {
              id: read.id,
              target: { ...scope, name: row.name, instance },
              expectedId: row.provider_id,
              remainingMs: read.remaining,
            }
          : null;
      });
    },
    /** Record the result once. Only a current proof may bind an as-yet unknown bucket ID. */
    finish(read, proof) {
      return transaction(async (sql) => {
        const present = proof.kind === "verified-present";
        const { rows } = await sql.query<{
          operation: string;
          eligible: boolean;
          resolved_uncertainty: boolean;
          result: "verified-present" | VerificationUncertainty;
        }>(
          `WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS now),
            candidate AS (
              SELECT o.id AS operation, o.provider_id AS previous_provider_id, v.id,
                (${bucketCanObserve}) AS eligible, v.deadline, v.started_at, checked.now,
                GREATEST(o.verified_at, o.retry_verified_at, prior.observed_at) AS prior_presence,
                o.state = 'uncertain' AND o.verified_at IS NULL AND o.retry_verified_at IS NULL
                  AND o.verification_resolved_at IS NULL AS unresolved
              FROM berth_bucket.verification v JOIN berth_bucket.operation o ON o.id = v.operation
                JOIN berth_bucket.plan p ON p.id = o.plan
                LEFT JOIN LATERAL (
                  SELECT observed_at FROM berth_bucket.verification WHERE operation = o.id AND provider_id IS NOT NULL
                  ORDER BY observed_at DESC LIMIT 1
                ) prior ON true, checked
              WHERE o.instance = $1 AND ${boundScope} AND v.id = $6 AND o.name = $7 AND v.settled_at IS NULL
            ), decision AS (
              SELECT candidate.*, CASE
                WHEN now >= deadline THEN 'verification-unavailable'
                WHEN NOT eligible OR previous_provider_id IS DISTINCT FROM $8::text THEN 'verification-stale'
                WHEN $9 <> 'verified-present' THEN $9
                WHEN $10::timestamptz < date_trunc('milliseconds', started_at) OR $10 > now OR $10 <= prior_presence THEN 'verification-stale'
                WHEN previous_provider_id IS NULL AND EXISTS (
                  SELECT FROM berth_bucket.operation WHERE provider_id = $11
                ) THEN 'verification-mismatch'
                ELSE 'verified-present' END AS result
              FROM candidate
            )
            UPDATE berth_bucket.verification v SET result = decision.result, settled_at = decision.now,
              observed_at = CASE WHEN decision.result = 'verified-present' THEN $10 END,
              provider_id = CASE WHEN decision.result = 'verified-present' THEN $11 END,
              resolved_uncertainty = decision.result = 'verified-present' AND decision.unresolved
            FROM decision WHERE v.id = decision.id
            RETURNING decision.operation, decision.eligible, v.result, v.resolved_uncertainty`,
          [
            read.target.instance,
            ...scopeValues,
            read.id,
            read.target.name,
            read.expectedId,
            proof.kind,
            present ? proof.observedAt : null,
            present ? proof.providerId : null,
          ],
        );
        const saved = rows[0];
        if (!saved?.eligible) return null;
        if (saved.resolved_uncertainty && present) {
          await sql.query(
            `UPDATE berth_bucket.operation SET provider_id = $2, verification_resolved_at = $3
              WHERE id = $1`,
            [saved.operation, proof.providerId, proof.observedAt],
          );
          await sql.query(
            `UPDATE berth_bucket.request SET resolved_at = $2
              WHERE operation = $1 AND charged_at IS NULL AND resolved_at IS NULL`,
            [saved.operation, proof.observedAt],
          );
        }

        const item = await project(sql, read.target.instance);
        if (!item) return null;
        return saved.result === "verified-present"
          ? { kind: "verified-present", item }
          : { kind: "uncertain", item, reason: saved.result };
      });
    },
  };
}
