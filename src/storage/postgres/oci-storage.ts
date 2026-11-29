import {
  decodeStorageSnapshot,
  isAllowanceTenancy,
  type OwnerReading,
} from "../../../contracts/oci-storage.ts";
import type {
  StorageEvidence,
  StorageRepository,
} from "../../application/oci-storage/contract.ts";
import {
  type HostedPostgresConfig,
  hostedPostgresClient,
} from "../../application/retained-trial-ledger/hosted-postgres.ts";

/** Validate the dedicated login, host, and TLS options before connecting. */
function storageConnection(
  configured: string | undefined,
  role: string,
  injected: Array<string | undefined> = [],
): HostedPostgresConfig {
  const url = new URL(configured ?? "");
  if (
    injected.some((value) => value !== undefined && value !== configured) ||
    url.protocol !== "postgresql:" ||
    url.username !== role ||
    !url.password ||
    !/^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$/.test(url.hostname) ||
    (url.port && url.port !== "5432") ||
    url.pathname !== "/neondb" ||
    url.hash ||
    [...url.searchParams].some(
      ([key, value]) =>
        url.searchParams.getAll(key).length !== 1 ||
        !(
          (key === "sslmode" && ["require", "verify-full"].includes(value)) ||
          (key === "channel_binding" && value === "require")
        ),
    )
  )
    throw Error("OCI storage database unavailable");
  return {
    host: url.hostname,
    port: 5432,
    database: "neondb",
    user: url.username,
    password: decodeURIComponent(url.password),
    ssl: { rejectUnauthorized: true },
    enableChannelBinding: true,
    requireChannelBinding: url.searchParams.has("channel_binding"),
    connectionTimeoutMillis: 1000,
    statement_timeout: 1000,
    query_timeout: 1500,
  };
}

/** Fail closed before a read or claim if the dedicated login has acquired broader Berth access. */
const verifyStorageRole = `SELECT
  current_user = $1 AND session_user = current_user
    AND current_database() = 'neondb' AND r.rolcanlogin
    AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole
      OR r.rolreplication OR r.rolbypassrls OR has_database_privilege(r.oid, current_database(), 'CREATE'))
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
    AND NOT EXISTS (SELECT FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_temp%'
      AND has_schema_privilege(r.oid, n.oid, 'CREATE'))
    AND NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE left(n.nspname, 6) = 'berth_' AND (
        has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
      )
    )
    AND NOT EXISTS (
      SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE left(n.nspname, 6) = 'berth_'
        AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
        AND NOT (n.nspname = 'berth_oci_allowances'
          AND p.oid = ANY($2::regprocedure[]))
    )
  AS restricted FROM pg_roles r WHERE r.rolname = current_user`;

/** Connect only as the expected role and reject extra Berth privileges before querying. */
function scopedQuery(
  tenancy: string,
  role: string,
  allowed: string[],
  configured: string | undefined,
  client: typeof hostedPostgresClient,
  injected?: Array<string | undefined>,
) {
  return async (text: string, parameters: unknown[] = []) => {
    if (!isAllowanceTenancy(tenancy)) throw Error("Invalid storage tenancy");
    const connection = client(storageConnection(configured, role, injected));
    try {
      await connection.connect();
      const check = await connection.query(verifyStorageRole, [role, allowed]);
      if (check.rows.length !== 1 || check.rows[0]?.restricted !== true)
        throw Error("OCI storage database privilege boundary failed");
      const { rows } = await connection.query(text, [tenancy, ...parameters]);
      if (rows.length !== 1) throw Error("OCI storage database unavailable");
      return rows[0]?.result as unknown;
    } finally {
      await connection.end();
    }
  };
}

/** Expose the snapshot and two bounded scheduled settlement operations for one tenancy. */
export function storageRepository(
  tenancy: string,
  env: Record<string, string | undefined>,
  client = hostedPostgresClient,
): StorageRepository {
  const query = scopedQuery(
    tenancy,
    "berth_oci_storage_runtime",
    [
      "berth_oci_allowances.storage_snapshot(text)",
      "berth_oci_allowances.claim_storage(text,timestamptz)",
      "berth_oci_allowances.finish_storage(text,timestamptz,text,jsonb)",
    ],
    env.BERTH_OCI_STORAGE_DATABASE_URL,
    client,
    [env.DATABASE_URL, env.DATABASE_URL_UNPOOLED],
  );

  return {
    /** Read the latest snapshot without contacting the provider or changing its freshness. */
    async read() {
      return decodeStorageSnapshot(
        await query(
          "SELECT berth_oci_allowances.storage_snapshot($1) AS result",
        ),
      );
    },
    /** Charge one refresh slot durably before issuing any OCI reads for the collection. */
    async claim(attemptedAt: string) {
      const result = await query(
        "SELECT berth_oci_allowances.claim_storage($1, $2) AS result",
        [attemptedAt],
      );
      if (typeof result !== "boolean") throw Error("Storage claim unavailable");
      return result;
    },
    /** Settle the same claim only. A failed attempt retains the previous dated reading. */
    async finish(attemptedAt: string, evidence: StorageEvidence) {
      await query(
        "SELECT berth_oci_allowances.finish_storage($1, $2, $3, $4) AS result",
        [
          attemptedAt,
          evidence.gap,
          evidence.monthly === undefined
            ? evidence.reading
            : { storage: evidence.reading, monthly: evidence.monthly },
        ],
      );
    },
  };
}

/** Save a qualified owner reading with a login that cannot read or settle collector state. */
export function ownerEvidenceWriter(
  tenancy: string,
  env: Record<string, string | undefined>,
  client = hostedPostgresClient,
) {
  const query = scopedQuery(
    tenancy,
    "berth_oci_evidence_runtime",
    ["berth_oci_allowances.save_owner_evidence(text,timestamptz,jsonb)"],
    env.BERTH_OCI_EVIDENCE_DATABASE_URL,
    client,
  );
  return async (reading: OwnerReading, accountUntil: number) => {
    const result = await query(
      "SELECT berth_oci_allowances.save_owner_evidence($1, $2, $3) AS result",
      [new Date(accountUntil).toISOString(), reading],
    );
    if (typeof result !== "boolean")
      throw Error("Owner allowance evidence unavailable");
    return result;
  };
}
