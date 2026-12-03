import {
  type HostedPostgresConfig,
  hostedPostgresClient,
} from "../../application/retained-trial-ledger/hosted-postgres.ts";
import type { BucketDatabase } from "./bucket-retry.ts";

/** Each managed capability connects as its own role with an independently checked grant rather than switching roles. */
export const managedBucketRoles = {
  read: "berth_bucket_reader",
  write: "berth_bucket_writer",
  settlement: "berth_bucket_settlement",
  removal: "berth_bucket_owner_evidence",
  allowance: "berth_bucket_allowance_reader",
  activation: "berth_setup_target",
  setupVerification: "berth_setup_verification",
} as const;

/** The adapter separates managed reads, execution, settlement, owner intake, allowance reads and Setup activation. */
type ManagedBucketAccess = keyof typeof managedBucketRoles;

/** Managed ledger relations visible to one or more restricted logins. */
type Table =
  | "plan"
  | "operation"
  | "delivery"
  | "request"
  | "retry"
  | "verification"
  | "teardown"
  | "teardown_request"
  | "name_refresh"
  | "name_refresh_request"
  | "name_refresh_start"
  | "name_refresh_diagnostic";
/** Column privileges are enumerated where broader table privileges would expose or change unrelated evidence. */
type Grants = Partial<
  Record<Table, { select?: string; insert?: string; update?: string }>
>;
const readable = { select: "*" };
const remove = { ...readable, update: "removed_at removal" };
const verificationIdentity = { select: "operation observed_at provider_id" };
const settleRequest = {
  ...readable,
  update: "charged_at result provider_receipt",
};
const expiringRefresh = {
  select: "id tenancy phase period_start expires_at",
  update: "phase gap names",
};
const expiringRequest = { select: "attempt settled_at deadline" };
const grants: Record<ManagedBucketAccess, Grants> = {
  read: {
    plan: readable,
    operation: readable,
    delivery: readable,
    request: readable,
    retry: readable,
    verification: readable,
    teardown: readable,
    teardown_request: { select: "teardown step charged_at id dispatched_at" },
    name_refresh: readable,
    name_refresh_request: readable,
    name_refresh_diagnostic: { select: "tenancy period_start attempt" },
  },
  write: {
    plan: {
      ...readable,
      insert:
        "id tenancy namespace region compartment name reviewed_at expires_at execution_starts_at execution_expires_at evidence reviewed_activity",
    },
    operation: {
      ...readable,
      insert: "plan tenancy name",
      update:
        "state changed_at lease lease_until provider_id verified_at next_check_at evidence_checks retry_verified_at retry_closed_at verification_resolved_at",
    },
    delivery: { ...readable, insert: "tenancy id" },
    request: {
      ...readable,
      insert: "operation lease action retry dispatched_at",
      update: "charged_at observation resolved_at",
    },
    retry: {
      ...readable,
      insert: "operation session scope source started_at deadline",
      update:
        "proof observed_at proposal_at approve_by creation_cutoff expires_at approved_at phase evidence_key headroom",
    },
    verification: {
      ...readable,
      insert: "operation started_at deadline",
      update: "settled_at observed_at provider_id result resolved_uncertainty",
    },
    teardown: {
      ...readable,
      insert:
        "provisioning provider_id reviewed_at approval_expires_at execution_expires_at changed_at",
      update: "state approved_at changed_at lease lease_until revision",
    },
    teardown_request: {
      ...settleRequest,
      insert: "teardown step dispatched_at",
    },
    name_refresh: {
      ...readable,
      insert:
        "tenancy region namespace mode accepted_at expires_at period_start",
      update: "phase observed_at gap required compartments covered names",
    },
    name_refresh_request: {
      ...readable,
      insert: "attempt step compartment dispatched_at deadline",
      update: "settled_at charged_at receipt",
    },
    name_refresh_start: {
      ...readable,
      insert: "tenancy region namespace request_id attempt reason",
    },
    name_refresh_diagnostic: {
      ...readable,
      insert: "tenancy period_start attempt",
    },
  },
  settlement: {
    plan: readable,
    operation: remove,
    verification: verificationIdentity,
    teardown: {
      ...readable,
      update: "state changed_at lease lease_until revision",
    },
    teardown_request: settleRequest,
    name_refresh: expiringRefresh,
    name_refresh_request: expiringRequest,
  },
  removal: {
    plan: readable,
    operation: remove,
    verification: verificationIdentity,
    teardown: {
      select: "id provisioning provider_id approved_at state owner_removed_at",
      update: "owner_removed_at",
    },
    name_refresh: expiringRefresh,
    name_refresh_request: expiringRequest,
  },
  allowance: {},
  activation: {},
  setupVerification: {},
};

/** Validate a direct Neon URL with verified TLS and required SCRAM channel binding. */
export function managedBucketDatabaseConfig(
  access: ManagedBucketAccess,
  value: string | undefined,
): HostedPostgresConfig {
  try {
    const url = new URL(value ?? "");
    if (
      url.protocol !== "postgresql:" ||
      url.username !== managedBucketRoles[access] ||
      !url.password ||
      !/^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$/.test(url.hostname) ||
      url.hostname.split(".")[0]?.endsWith("-pooler") ||
      (url.port && url.port !== "5432") ||
      url.pathname !== "/neondb" ||
      url.hash ||
      url.searchParams.get("sslmode") !== "verify-full" ||
      url.searchParams.get("channel_binding") !== "require" ||
      [...url.searchParams].length !== 2
    )
      throw Error();
    return {
      host: url.hostname,
      port: 5432,
      database: "neondb",
      user: url.username,
      password: decodeURIComponent(url.password),
      ssl: { rejectUnauthorized: true },
      enableChannelBinding: true,
      requireChannelBinding: true,
      connectionTimeoutMillis: 1000,
      statement_timeout: 2000,
      query_timeout: 2500,
      options:
        "-c search_path=pg_catalog -c idle_in_transaction_session_timeout=4000 -c lock_timeout=1500",
    };
  } catch {
    throw Error("Invalid managed bucket database binding");
  }
}

const snapshot = "berth_oci_allowances.storage_snapshot(text)";
const projection =
  "berth_request_activity.projection(text,timestamp with time zone)";
const admission = "berth_request_activity.admission_open(text)";
const functions: Record<ManagedBucketAccess, string[]> = {
  read: [projection],
  write: [
    projection,
    admission,
    "berth_setup_control.runtime_binding(text,text,boolean)",
  ],
  settlement: [],
  removal: [],
  allowance: [snapshot],
  activation: [
    "berth_setup_control.active_revision(text,text)",
    "berth_setup_control.activate(text,text,uuid,uuid,text)",
    "berth_setup_control.confirm_runtime(text,text,uuid,uuid,text)",
    "berth_setup_control.activate_oci_verification(text,text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,text,text)",
  ],
  setupVerification: [
    "berth_setup_control.oci_setup_status(text,uuid)",
    "berth_setup_control.claim_oci_verification_read(text,text,uuid,uuid,text,text)",
    "berth_setup_control.record_oci_verification_read(text,text,uuid,uuid,uuid,text,timestamptz,text)",
    "berth_setup_control.seal_oci_verification(text,text,uuid,uuid)",
    "berth_setup_control.finish_oci_verification(text,text,uuid,uuid)",
    "berth_setup_control.oci_verification_proof(text,text,uuid,uuid)",
  ],
};
const verifyConnection = `WITH expected_functions AS (
  SELECT to_regprocedure(signature)::oid AS oid FROM unnest($3::text[]) AS expected(signature)
)
SELECT current_user = $1 AND session_user = current_user
  AND current_database() = 'neondb' AND r.rolcanlogin
  AND has_schema_privilege(r.oid, $4, 'USAGE')
  AND NOT EXISTS (
    SELECT FROM expected_functions e
    LEFT JOIN pg_proc p ON p.oid = e.oid
    WHERE p.oid IS NULL OR NOT has_function_privilege(r.oid, p.oid, 'EXECUTE')
      OR NOT has_schema_privilege(r.oid, p.pronamespace, 'USAGE')
  )
  AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreatedb OR r.rolcreaterole
    OR r.rolreplication OR r.rolbypassrls OR has_database_privilege(r.oid, current_database(), 'CREATE'))
  AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
  AND NOT EXISTS (SELECT FROM pg_database WHERE datdba = r.oid)
  AND NOT EXISTS (SELECT FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_temp%'
    AND (n.nspowner = r.oid OR has_schema_privilege(r.oid, n.oid, 'CREATE')
      OR (left(n.nspname, 6) = 'berth_' AND has_schema_privilege(r.oid, n.oid, 'USAGE WITH GRANT OPTION'))))
  AND NOT EXISTS (
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE left(n.nspname, 6) = 'berth_' AND (
      c.relowner = r.oid
      OR (c.relkind IN ('r','p','v','m','f') AND (
        has_table_privilege(r.oid,c.oid,'DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
        OR has_table_privilege(r.oid,c.oid,'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
        OR pg_has_role(r.oid, c.relowner, 'MEMBER')
        OR EXISTS (
          SELECT FROM pg_attribute a CROSS JOIN (VALUES ('select'), ('insert'), ('update'), ('references')) AS p(privilege)
          WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            AND (has_column_privilege(r.oid,c.oid,a.attnum,p.privilege || ' WITH GRANT OPTION')
              OR has_column_privilege(r.oid,c.oid,a.attnum,p.privilege)
              IS DISTINCT FROM COALESCE(n.nspname = 'berth_bucket' AND (
                $2::jsonb -> c.relname ->> p.privilege = '*' OR
                a.attname::text = ANY(string_to_array($2::jsonb -> c.relname ->> p.privilege, ' '))
              ), false))
        )
      )) OR (c.relkind = 'S' AND has_sequence_privilege(r.oid,c.oid,'USAGE,SELECT,UPDATE'))
    )
  )
  AND NOT EXISTS (
    SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE left(n.nspname, 6) = 'berth_' AND (
      p.proowner = r.oid OR has_function_privilege(r.oid,p.oid,'EXECUTE WITH GRANT OPTION')
      OR (has_function_privilege(r.oid,p.oid,'EXECUTE')
        AND NOT EXISTS (SELECT FROM expected_functions e WHERE e.oid = p.oid))
    )
  ) AS restricted FROM pg_roles r WHERE r.rolname = current_user`;

/** Connect with the checked role, inspect its effective grants and close after one bounded exchange. */
export function managedBucketConnection(
  access: ManagedBucketAccess,
  config: HostedPostgresConfig,
  open = hostedPostgresClient,
) {
  return async <T>(work: (sql: BucketDatabase) => Promise<T>): Promise<T> => {
    const connection = open(config);
    try {
      await connection.connect();
      const check = await connection.query(verifyConnection, [
        managedBucketRoles[access],
        JSON.stringify(grants[access]),
        functions[access],
        access === "allowance"
          ? "berth_oci_allowances"
          : access === "activation" || access === "setupVerification"
            ? "berth_setup_control"
            : "berth_bucket",
      ]);
      if (check.rows.length !== 1 || check.rows[0]?.restricted !== true)
        throw Error("Unexpected managed bucket privileges");
      return await work(connection);
    } catch {
      throw Error("Managed bucket database unavailable");
    } finally {
      await connection.end();
    }
  };
}

/** Read the separately collected allowance snapshot without being able to claim or change it. */
export function managedBucketAllowanceSnapshot(
  connect: ReturnType<typeof managedBucketConnection>,
  tenancy: string,
): Promise<unknown> {
  return connect(async (db) => {
    const { rows } = await db.query<{ result: unknown }>(
      "SELECT berth_oci_allowances.storage_snapshot($1) AS result",
      [tenancy],
    );
    return rows[0]?.result;
  });
}
