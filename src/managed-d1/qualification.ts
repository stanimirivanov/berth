import { createHash } from "node:crypto";
import type { Client } from "pg";
import type { D1Management } from "../application/d1/contract.ts";
import {
  type D1Claim,
  type D1ScheduledDelivery,
  d1Delivery,
} from "../application/d1/lifecycle.ts";
import { d1Schedule } from "../application/d1/scheduled.ts";
import {
  isD1FixtureTimestamp,
  isD1Uuid,
} from "../application/d1/validation.ts";
import { hostedPostgresClient } from "../application/retained-trial-ledger/hosted-postgres.ts";
import { postgresD1ScheduleLedger } from "../storage/postgres/d1-lifecycle.ts";

const inert = "berth-d1-disabled";
const minute = 60_000;
const target = {
  instanceId: "25700000-0000-4000-8000-000000000001",
  accountId: "25700000000000000000000000000001",
  name: "berth-synthetic-d1-257",
  uuid: "25700000-0000-4000-8000-000000000002",
};

/** Admit only the exact synthetic instance after the ledger has retained its DELETE acknowledgment. */
function isAcknowledgedFixture(claim: D1Claim, binding: Binding) {
  const { action, scope } = claim;
  return (
    action.kind === "verify-delete" &&
    claim.dispatchId === binding.dispatchId &&
    action.instanceId === target.instanceId &&
    action.ownership.source === "synthetic-correlated-create" &&
    action.ownership.accountId === target.accountId &&
    action.ownership.name === target.name &&
    action.ownership.uuid === target.uuid &&
    action.proof.source === "synthetic-fixture" &&
    action.proof.empty === true &&
    action.proof.writeExcluded === true &&
    action.proof.target?.accountId === target.accountId &&
    action.proof.target.name === target.name &&
    action.proof.target.uuid === target.uuid &&
    isD1FixtureTimestamp(action.proof.observedAt) &&
    action.proof.observedAt <= binding.first &&
    isD1FixtureTimestamp(action.proof.writeExcludedUntil) &&
    action.proof.writeExcludedUntil === binding.cutoff &&
    scope.accountId === target.accountId &&
    scope.name === target.name
  );
}

/** Validate an independently pinned branch and endpoint with one bounded pair of UTC cron ticks. */
function qualificationBinding(env: NodeJS.ProcessEnv) {
  const operationId = env.BERTH_D1_QUALIFICATION_OPERATION_ID;
  const dispatchId = env.BERTH_D1_QUALIFICATION_DISPATCH_ID;
  const triggerId = env.BERTH_D1_QUALIFICATION_TRIGGER_ID;
  const branch = env.BERTH_D1_QUALIFICATION_BRANCH_ID;
  const endpoint = env.BERTH_D1_QUALIFICATION_ENDPOINT;
  const first = env.BERTH_D1_QUALIFICATION_FIRST_AT;
  const second = env.BERTH_D1_QUALIFICATION_SECOND_AT;
  const cutoff = env.BERTH_D1_QUALIFICATION_CUTOFF;
  if (
    env.DATABASE_URL !== inert ||
    env.DATABASE_URL_UNPOOLED !== inert ||
    !branch ||
    !/^br-[a-z0-9][a-z0-9-]*$/.test(branch) ||
    env.NEON_BRANCH_ID !== branch ||
    !endpoint ||
    !/^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/.test(endpoint) ||
    endpoint.split(".", 1)[0]?.endsWith("-pooler") ||
    !isD1Uuid(operationId) ||
    operationId === target.instanceId ||
    !isD1Uuid(dispatchId) ||
    !triggerId?.startsWith("trigger-") ||
    !isD1Uuid(triggerId.slice(8)) ||
    !isD1FixtureTimestamp(first) ||
    !isD1FixtureTimestamp(second) ||
    !isD1FixtureTimestamp(cutoff) ||
    Date.parse(first) % minute !== 0 ||
    Date.parse(second) - Date.parse(first) !== minute ||
    cutoff <= second ||
    Date.parse(cutoff) - Date.parse(first) > 5 * minute
  )
    return;

  try {
    const url = new URL(env.BERTH_D1_QUALIFICATION_DATABASE_URL ?? "");
    if (
      url.protocol !== "postgresql:" ||
      url.hostname !== endpoint ||
      url.username !== "berth_d1_scheduler" ||
      !url.password ||
      (url.port && url.port !== "5432") ||
      url.pathname !== "/neondb" ||
      url.hash ||
      url.searchParams.get("sslmode") !== "verify-full" ||
      url.searchParams.get("channel_binding") !== "require" ||
      [...url.searchParams].length !== 2
    )
      return;

    return {
      branch,
      operationId,
      dispatchId,
      triggerId,
      first,
      second,
      cutoff,
      cutoffMilliseconds: Date.parse(cutoff),
      endpoint,
      password: decodeURIComponent(url.password),
    };
  } catch {
    return;
  }
}

/** Validated deployment bindings, including the loaded restricted role password. */
type Binding = NonNullable<ReturnType<typeof qualificationBinding>>;

/** Reject any lifecycle action other than the final synthetic inventory. */
async function unavailable(): Promise<never> {
  throw Error("Only synthetic final inventory is available");
}

/** Record allowlisted outcome and attested digest for comparison with the durable receipt. */
function diagnostic(
  event: "first-receipt-committed" | "first-no-claim" | "synthetic-inventory",
  delivery: D1ScheduledDelivery,
) {
  console.log(
    JSON.stringify({
      d1Qualification: event,
      deliveryHash: delivery.hash,
      scheduledAt: delivery.scheduledAt,
    }),
  );
}

/** Model one authenticated, empty account listing entirely in the process. */
function syntheticInventory(delivery: D1ScheduledDelivery): D1Management {
  return {
    create: unavailable,
    get: unavailable,
    remove: unavailable,
    /** Charge the existing ledger before returning the simulated empty listing. */
    async inventory(signal, reserve) {
      if (signal.aborted || !(await reserve?.("inventory")) || signal.aborted)
        return { kind: "blocked", reason: "cancelled" };
      diagnostic("synthetic-inventory", delivery);
      return { kind: "complete", accountId: target.accountId, databases: [] };
    },
  };
}

/** Roll back claims made with an unexpected action or occurrence order while still holding its row lock. */
async function claimOccurrence(
  db: Client,
  binding: Binding,
  delivery: D1ScheduledDelivery,
  first: boolean,
) {
  const { operationId: id, cutoffMilliseconds: cutoff } = binding;
  if (Date.now() >= cutoff) return null;
  const ledger = postgresD1ScheduleLedger(db, {
    cutoff: binding.cutoff,
    priorOccurrence: first ? null : binding.first,
  });
  await db.query("BEGIN");
  let committed = false;
  try {
    const claim = await ledger.begin(id, delivery);
    if (
      !claim ||
      !isAcknowledgedFixture(claim, binding) ||
      Date.now() >= cutoff
    )
      return null;
    if (first) {
      // Let the durable digest fence reject exact replays before checking for another A digest.
      const {
        rows: [receipt],
      } = await db.query<{ count: number }>(
        "SELECT count(operation_id)::integer AS count FROM berth_d1.schedule_receipt WHERE operation_id = $1",
        [id],
      );
      if (receipt?.count !== 1) return null;
    }
    if (Date.now() >= cutoff) return null;
    await db.query("COMMIT");
    committed = true;
    return {
      ...claim,
      remainingMilliseconds: Math.min(
        claim.remainingMilliseconds,
        cutoff - Date.now(),
      ),
    };
  } finally {
    if (!committed) await db.query("ROLLBACK");
  }
}

/** Open one verified connection only for a native delivery matching a planned, live UTC tick. */
async function qualify(binding: Binding, delivery: D1ScheduledDelivery) {
  const first = delivery.scheduledAt === binding.first;
  const now = Date.now();
  if (
    (!first && delivery.scheduledAt !== binding.second) ||
    now >= binding.cutoffMilliseconds ||
    now < Date.parse(delivery.scheduledAt)
  )
    return false;

  // pg accepts the replication startup parameter even though ClientConfig omits it.
  const config = {
    host: binding.endpoint,
    port: 5432,
    database: "neondb",
    user: "berth_d1_scheduler",
    password: binding.password,
    application_name: "berth-d1-neon-qualification",
    ssl: { rejectUnauthorized: true },
    sslnegotiation: "postgres",
    enableChannelBinding: true,
    requireChannelBinding: true,
    replication: "false",
    options:
      "-c search_path=pg_catalog -c idle_in_transaction_session_timeout=3000 -c lock_timeout=1500",
    connectionTimeoutMillis: 1500,
    statement_timeout: 1500,
    query_timeout: 2000,
  } as const;
  const db = hostedPostgresClient(config);
  db.on("error", () => {});
  try {
    await db.connect();
    const ledger = postgresD1ScheduleLedger(db);
    const id = binding.operationId;
    if (first) {
      if (!(await claimOccurrence(db, binding, delivery, true))) {
        diagnostic("first-no-claim", delivery);
        return false;
      }
      diagnostic("first-receipt-committed", delivery);
      return true;
    }

    await d1Delivery(
      {
        ...ledger,
        begin: () => claimOccurrence(db, binding, delivery, false),
        reserve: (claim, kind) =>
          kind === "inventory" && Date.now() < binding.cutoffMilliseconds
            ? ledger.reserve(claim, kind)
            : Promise.resolve(false),
        acknowledgeDelete: () => Promise.resolve(false),
        /** Keep the Function cutoff independent of the SQL boundary. */
        async settle(claim, outcome) {
          if (Date.now() < binding.cutoffMilliseconds)
            await ledger.settle(claim, outcome);
        },
      },
      syntheticInventory(delivery),
    ).deliver(id, delivery);
    return false;
  } finally {
    const timer = setTimeout(
      () => db.connection.stream.destroy(),
      1000,
    ).unref();
    try {
      await db.end();
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Fingerprint only the ordered nonsecret values checked at startup for private deployment readback. */
function reportBinding(binding: Binding) {
  const values = [
    inert,
    inert,
    binding.branch,
    binding.endpoint,
    binding.operationId,
    binding.dispatchId,
    binding.triggerId,
    binding.first,
    binding.second,
    binding.cutoff,
  ];
  console.log(
    JSON.stringify({
      d1Qualification: "binding-validated",
      bindingSha256: createHash("sha256")
        .update(JSON.stringify(values))
        .digest("hex"),
    }),
  );
}

const binding = qualificationBinding(process.env);
if (binding) reportBinding(binding);

/** Reuse the native envelope handler and request one retry only for the committed first claim. */
export default {
  /** Return redacted, bodyless responses. The gateway must strip forged attestation headers. */
  async fetch(request: Request): Promise<Response> {
    if (!binding) return new Response(null, { status: 503 });
    let retry = false;
    const response = await d1Schedule(binding, {
      /** Interpose the one controlled retry after the native handler admits the occurrence. */
      async deliver(_id, delivery) {
        retry = await qualify(binding, delivery);
      },
    }).fetch(request);
    return retry && response.status === 204
      ? new Response(null, { status: 503, headers: { "Retry-After": "3" } })
      : response;
  },
};
