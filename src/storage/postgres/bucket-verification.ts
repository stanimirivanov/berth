import type {
  InventoryInstance,
  VerificationUncertainty,
} from "../../../contracts/inventory.ts";
import type {
  BucketScope,
  BucketVerificationLedger,
} from "../../application/bucket-provisioning/contract.ts";
import type { BucketDatabase } from "./bucket-retry.ts";

const readMs = 2000;
const cooldownMs = 5000;

/** Check that the saved instance has no live provisioning write or Retry read to supersede. */
export const bucketCanObserve = `o.state IN ('uncertain','succeeded')
  AND o.removed_at IS NULL AND o.retry_closed_at IS NULL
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
    begin(instance) {
      return transaction(async (sql) => {
        const { rows } = await sql.query<{
          id: string;
          name: string;
          provider_id: string | null;
        }>(
          `WITH checked AS (SELECT clock_timestamp() AS now),
            selected AS (
              SELECT o.id, o.name, o.provider_id, checked.now
              FROM berth_bucket.operation o JOIN berth_bucket.plan p ON p.id = o.plan, checked
              WHERE o.instance = $1 AND ${boundScope} AND ${bucketCanObserve}
              AND NOT EXISTS (
                SELECT FROM berth_bucket.verification v JOIN berth_bucket.operation prior ON prior.id = v.operation
                WHERE prior.tenancy = p.tenancy AND (
                  v.settled_at IS NULL AND v.deadline > checked.now
                  OR v.operation = o.id AND v.started_at > checked.now - $7::int * interval '1 millisecond'
                )
              )
            ), reserved AS (
              INSERT INTO berth_bucket.verification (operation, started_at, deadline)
              SELECT id, now, now + $6::int * interval '1 millisecond' FROM selected
              RETURNING id, operation
            )
            SELECT reserved.id, selected.name, selected.provider_id
            FROM reserved JOIN selected ON selected.id = reserved.operation`,
          [instance, ...scopeValues, readMs, cooldownMs],
        );
        const row = rows[0];
        return row
          ? {
              id: row.id,
              target: { ...scope, name: row.name, instance },
              expectedId: row.provider_id,
              remainingMs: readMs,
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
          previous_provider_id: string | null;
          eligible: boolean;
          result: "verified-present" | VerificationUncertainty;
        }>(
          `WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS now),
            candidate AS (
              SELECT o.id AS operation, o.provider_id AS previous_provider_id, v.id,
                (${bucketCanObserve}) AS eligible, v.deadline, v.started_at, checked.now,
                GREATEST(o.verified_at, o.retry_verified_at, prior.observed_at) AS prior_presence,
                o.state = 'uncertain' AND o.verified_at IS NULL AND o.retry_verified_at IS NULL
                  AND prior.observed_at IS NULL AS unresolved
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
            RETURNING decision.operation, decision.previous_provider_id, decision.eligible, v.result`,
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
        if (
          saved.result === "verified-present" &&
          saved.previous_provider_id === null &&
          present
        )
          await sql.query(
            "UPDATE berth_bucket.operation SET provider_id = $2 WHERE id = $1",
            [saved.operation, proof.providerId],
          );

        const item = await project(sql, read.target.instance);
        if (!item) return null;
        return saved.result === "verified-present"
          ? { kind: "verified-present", item }
          : { kind: "uncertain", item, reason: saved.result };
      });
    },
  };
}
