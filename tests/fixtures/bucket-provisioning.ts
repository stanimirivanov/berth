import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import {
  bucketReviewFixtureApi,
  bucketReviewFixtureReader,
  fixtureBucketScope,
} from "../../scripts/bucket-review-fixtures.ts";
import type {
  NameRefreshProvider,
  NameRefreshReceipt,
} from "../../src/application/bucket-name-refresh/contract.ts";
import { bucketNameRefresh } from "../../src/application/bucket-name-refresh/refresh.ts";
import type {
  BucketClaim,
  BucketObservation,
  BucketProvider,
  BucketTarget,
  BucketVerificationObserver,
  ScopedBucketReviewReader,
} from "../../src/application/bucket-provisioning/contract.ts";
import { bucketProvisioning } from "../../src/application/bucket-provisioning/provisioning.ts";
import { bucketRetryActions } from "../../src/application/bucket-provisioning/retry.ts";
import { bucketProvisioningSchedule } from "../../src/application/bucket-provisioning/scheduled.ts";
import type {
  TeardownProvider,
  TeardownStep,
} from "../../src/application/bucket-provisioning/teardown.ts";
import { verifyBucket } from "../../src/application/bucket-provisioning/verification.ts";
import { retryApi } from "../../src/application/retry/api.ts";
import { postgresBucketProvisioning } from "../../src/storage/postgres/bucket-provisioning.ts";
import type { BucketDatabase } from "../../src/storage/postgres/bucket-retry.ts";

/** This public fixture value only unlocks the local synthetic Retry routes. */
export const fixtureRetryOwner = `berth-retry-owner-v1.${"bucket-fixture-owner-action".repeat(2)}`;
const scope = fixtureBucketScope;
const trigger = "fixture-bucket-provisioning";

/** A deliberate synthetic provider with no network, credential or object methods. */
export function bucketProviderFixture(now: () => number = Date.now) {
  const observations = new Map<string, BucketObservation>();
  const calls: {
    action: "create" | "get" | TeardownStep;
    target: BucketTarget;
  }[] = [];
  const revisions = new Map<string, string>();
  const provider: BucketProvider & { teardown: TeardownProvider } = {
    async teardown(step, target, providerId, revision) {
      calls.push({ action: step, target });
      const current = observations.get(target.name);
      const latest =
        revisions.get(target.name) ?? `revision-${current?.instance}`;
      switch (step) {
        case "identity":
        case "revision":
          if (!current) return { kind: "incomplete" };
          return { kind: "identified", bucket: current, revision: latest };
        case "objects":
        case "versions":
        case "uploads":
          return { kind: "empty" };
        case "delete":
          if (!current || current.id !== providerId || latest !== revision)
            return { kind: "changed" };
          observations.delete(target.name);
          return {
            kind: "deleted",
            receipt: {
              status: 204,
              requestId: `synthetic/delete/${target.instance}`,
              observedAt: new Date(now()).toISOString(),
            },
          };
        case "absence":
          return current || revision === null
            ? { kind: "incomplete" }
            : {
                kind: "absent",
                target,
                providerId,
                revision,
                receipt: {
                  status: 200,
                  requestId: `synthetic/list/${target.instance}`,
                  observedAt: new Date(now()).toISOString(),
                },
              };
      }
    },
    async create(target, configuration) {
      calls.push({ action: "create", target });
      if (observations.has(target.name)) throw Error("Synthetic collision");
      const result = {
        ...target,
        id: `ocid1.bucket.oc1.eu-frankfurt-1.${target.instance}`,
        ...configuration,
      };
      observations.set(target.name, result);
      return result;
    },
    async inspect(target) {
      calls.push({ action: "get", target });
      const observation = observations.get(target.name);
      return observation
        ? { kind: "present", observation }
        : { kind: "not-found" };
    },
    async get(target) {
      calls.push({ action: "get", target });
      const result = observations.get(target.name);
      if (!result) throw Error("Synthetic absence");
      return result;
    },
  };
  return { provider, calls, observations, revisions };
}

/** Retain one saved synthetic observation between collection runs. */
export function savedBucketReviewFixtureReader() {
  const observations = new Map<
    string,
    {
      at: number;
      evidence: Awaited<ReturnType<typeof bucketReviewFixtureReader.read>>;
    }
  >();
  return {
    async read(name: string, now: number) {
      const saved = observations.get(name);
      if (saved && now - saved.at < 120_000)
        return structuredClone(saved.evidence);
      const evidence = await bucketReviewFixtureReader.read(name, now);
      observations.set(name, { at: now, evidence });
      return structuredClone(evidence);
    },
  };
}

/** Install the local schema on the explicitly selected disposable loopback database. */
export async function bucketProvisioningFixture(
  evidence: ScopedBucketReviewReader = savedBucketReviewFixtureReader(),
  provider: BucketProvider & {
    teardown?: TeardownProvider;
  } = bucketProviderFixture().provider,
  leaseMs = 20_000,
  legacyApproval?: { operation: string; name: string; expiresAt: string },
) {
  const port = Number(process.env.BERTH_TEST_POSTGRES_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Set BERTH_TEST_POSTGRES_PORT to fresh loopback PostgreSQL");
  const options = {
    host: "127.0.0.1",
    port,
    database: "neondb",
    password: "berth-test-only",
    connectionTimeoutMillis: 4000,
    statement_timeout: 4000,
  };
  const installer = new Pool({ ...options, user: "postgres" });
  const writer = new Pool({ ...options, user: "berth_bucket_fixture_writer" });
  const reader = new Pool({ ...options, user: "berth_bucket_fixture_reader" });
  const removal = new Pool({
    ...options,
    user: "berth_bucket_fixture_removal",
  });
  const settlement = new Pool({
    ...options,
    user: "berth_bucket_fixture_settlement",
  });
  let clockOffset = 0;
  const now = () => Date.now() + clockOffset;
  try {
    const migrations = process.cwd().endsWith("/ui")
      ? "../migrations"
      : "migrations";
    await installer.query(
      await readFile(`${migrations}/018_bucket_provisioning.sql`, "utf8"),
    );
    if (legacyApproval) {
      const { operation, name, expiresAt } = legacyApproval;
      await installer.query(
        `WITH retained AS (
            INSERT INTO berth_bucket.plan (id, tenancy, namespace, region, compartment,
              name, reviewed_at, expires_at, evidence, reviewed_activity)
            VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, clock_timestamp(), $6, '{}', '{}')
            RETURNING id
          )
          INSERT INTO berth_bucket.operation (id, plan, tenancy, name)
          SELECT $7, id, $1, $5 FROM retained`,
        [
          scope.tenancy,
          scope.namespace,
          scope.region,
          scope.compartment,
          name,
          expiresAt,
          operation,
        ],
      );
    }
    await installer.query(
      await readFile(`${migrations}/019_bucket_waiting.sql`, "utf8"),
    );
    await installer.query(
      await readFile(`${migrations}/020_bucket_retry.sql`, "utf8"),
    );
    await installer.query(
      await readFile(`${migrations}/021_bucket_verification.sql`, "utf8"),
    );
    await installer.query(
      await readFile(`${migrations}/022_bucket_teardown.sql`, "utf8"),
    );
    await installer.query(
      await readFile(`${migrations}/024_bucket_name_refresh.sql`, "utf8"),
    );
    await installer.query(
      await readFile(`${migrations}/029_bucket_execution_start.sql`, "utf8"),
    );
    await installer.query(`BEGIN;
      CREATE ROLE berth_bucket_fixture_reader LOGIN NOINHERIT PASSWORD '${options.password}';
      CREATE ROLE berth_bucket_fixture_writer LOGIN NOINHERIT PASSWORD '${options.password}';
      CREATE ROLE berth_bucket_fixture_removal LOGIN NOINHERIT PASSWORD '${options.password}';
      CREATE ROLE berth_bucket_fixture_settlement LOGIN NOINHERIT PASSWORD '${options.password}';
      GRANT USAGE ON SCHEMA berth_bucket TO berth_bucket_fixture_reader, berth_bucket_fixture_writer,
        berth_bucket_fixture_removal, berth_bucket_fixture_settlement;
      GRANT SELECT ON berth_bucket.plan, berth_bucket.operation, berth_bucket.delivery,
        berth_bucket.request, berth_bucket.retry TO
        berth_bucket_fixture_reader, berth_bucket_fixture_writer, berth_bucket_fixture_removal;
      GRANT SELECT ON berth_bucket.teardown TO berth_bucket_fixture_reader, berth_bucket_fixture_writer;
      GRANT SELECT ON berth_bucket.teardown_request TO berth_bucket_fixture_writer, berth_bucket_fixture_settlement;
      GRANT SELECT (teardown, step, charged_at, id, dispatched_at)
        ON berth_bucket.teardown_request TO berth_bucket_fixture_reader;
      GRANT SELECT ON berth_bucket.teardown, berth_bucket.operation, berth_bucket.plan TO berth_bucket_fixture_settlement;
      GRANT SELECT (id, provisioning, provider_id, approved_at, state, owner_removed_at)
        ON berth_bucket.teardown TO berth_bucket_fixture_removal;
      GRANT INSERT (provisioning, provider_id, reviewed_at, approval_expires_at, execution_expires_at, changed_at)
        ON berth_bucket.teardown TO berth_bucket_fixture_writer;
      GRANT INSERT (teardown, step, dispatched_at) ON berth_bucket.teardown_request TO berth_bucket_fixture_writer;
      GRANT UPDATE (state, approved_at, changed_at, lease, lease_until, revision)
        ON berth_bucket.teardown TO berth_bucket_fixture_writer;
      GRANT UPDATE (state, changed_at, lease, lease_until, revision)
        ON berth_bucket.teardown TO berth_bucket_fixture_settlement;
      GRANT UPDATE (owner_removed_at) ON berth_bucket.teardown TO berth_bucket_fixture_removal;
      GRANT UPDATE (charged_at, result, provider_receipt) ON berth_bucket.teardown_request TO
        berth_bucket_fixture_writer, berth_bucket_fixture_settlement;
      GRANT SELECT ON berth_bucket.verification TO berth_bucket_fixture_reader, berth_bucket_fixture_writer;
      GRANT SELECT (operation, observed_at, provider_id) ON berth_bucket.verification TO
        berth_bucket_fixture_removal, berth_bucket_fixture_settlement;
      GRANT INSERT (id, tenancy, namespace, region, compartment, name, reviewed_at, expires_at, execution_starts_at, execution_expires_at, evidence, reviewed_activity)
        ON berth_bucket.plan TO berth_bucket_fixture_writer;
      GRANT INSERT (plan, tenancy, name) ON berth_bucket.operation TO berth_bucket_fixture_writer;
      GRANT INSERT (tenancy, id) ON berth_bucket.delivery TO berth_bucket_fixture_writer;
      GRANT INSERT (operation, lease, action, retry, dispatched_at) ON berth_bucket.request TO berth_bucket_fixture_writer;
      GRANT UPDATE (state, changed_at, lease, lease_until, provider_id, verified_at, next_check_at, evidence_checks, retry_verified_at, retry_closed_at, verification_resolved_at)
        ON berth_bucket.operation TO berth_bucket_fixture_writer;
      GRANT UPDATE (charged_at, observation, resolved_at) ON berth_bucket.request TO berth_bucket_fixture_writer;
      GRANT INSERT (operation, session, scope, source, started_at, deadline)
        ON berth_bucket.retry TO berth_bucket_fixture_writer;
      GRANT UPDATE (proof, observed_at, proposal_at, approve_by, creation_cutoff, expires_at, approved_at, phase, evidence_key, headroom)
        ON berth_bucket.retry TO berth_bucket_fixture_writer;
      GRANT INSERT (operation, started_at, deadline) ON berth_bucket.verification TO berth_bucket_fixture_writer;
      GRANT UPDATE (settled_at, observed_at, provider_id, result, resolved_uncertainty)
        ON berth_bucket.verification TO berth_bucket_fixture_writer;
      GRANT UPDATE (removed_at, removal) ON berth_bucket.operation TO
        berth_bucket_fixture_removal, berth_bucket_fixture_settlement;
      GRANT SELECT ON berth_bucket.name_refresh, berth_bucket.name_refresh_request
        TO berth_bucket_fixture_reader, berth_bucket_fixture_writer;
      GRANT SELECT ON berth_bucket.name_refresh_start,
        berth_bucket.name_refresh_diagnostic TO berth_bucket_fixture_writer;
      GRANT SELECT (tenancy, period_start, attempt) ON berth_bucket.name_refresh_diagnostic
        TO berth_bucket_fixture_reader;
      GRANT INSERT ON berth_bucket.name_refresh, berth_bucket.name_refresh_start,
        berth_bucket.name_refresh_request, berth_bucket.name_refresh_diagnostic TO berth_bucket_fixture_writer;
      GRANT UPDATE (phase, observed_at, gap, required, compartments, covered, names) ON berth_bucket.name_refresh
        TO berth_bucket_fixture_writer;
      GRANT UPDATE (settled_at, charged_at, receipt) ON berth_bucket.name_refresh_request TO berth_bucket_fixture_writer;
      GRANT SELECT (id, tenancy, phase, period_start, expires_at) ON berth_bucket.name_refresh
        TO berth_bucket_fixture_removal, berth_bucket_fixture_settlement;
      GRANT SELECT (attempt, settled_at, deadline) ON berth_bucket.name_refresh_request
        TO berth_bucket_fixture_removal, berth_bucket_fixture_settlement;
      GRANT UPDATE (phase, gap, names) ON berth_bucket.name_refresh
        TO berth_bucket_fixture_removal, berth_bucket_fixture_settlement;
      COMMIT;`);
  } catch (error) {
    await Promise.all([
      installer.end(),
      writer.end(),
      reader.end(),
      removal.end(),
      settlement.end(),
    ]);
    throw error;
  }

  /** Acquire a fresh connection for each durable transaction and read. */
  function connect(pool: Pool) {
    return async <T>(work: (sql: BucketDatabase) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        return await work({
          query(text, values = []) {
            // Move all SQL gate clocks together without sleeping or driving any provider timer.
            const reference = `$${values.length + 1}`;
            const shifted = text.replace(
              /\b(?:clock_timestamp|transaction_timestamp)\(\)/g,
              (timestamp) =>
                `(${timestamp} + ${reference}::bigint * interval '1 millisecond')`,
            );
            return clockOffset && shifted !== text
              ? client.query(shifted, [...values, clockOffset])
              : client.query(text, values);
          },
        });
      } finally {
        client.release();
      }
    };
  }

  /** Reconstruct the hosted composition and exercise denial with a mismatched fixture login. */
  function restart({
    writeAsReader = false,
    removalAsWriter = false,
    storeScope = scope,
    applicationScope = storeScope,
    beforeReservation,
    observeVerification,
  }: {
    writeAsReader?: boolean;
    removalAsWriter?: boolean;
    storeScope?: typeof scope;
    applicationScope?: typeof scope;
    beforeReservation?: (claim: BucketClaim) => Promise<void>;
    observeVerification?: BucketVerificationObserver;
  } = {}) {
    const store = postgresBucketProvisioning(
      {
        write: connect(writeAsReader ? reader : writer),
        read: connect(reader),
        settlement: connect(settlement),
        removal: connect(removalAsWriter ? writer : removal),
      },
      storeScope,
      leaseMs,
      { nameRefresh: true },
    );
    const workflow = bucketProvisioning(applicationScope, evidence, store);
    const reviewApi = bucketReviewFixtureApi(Date.now, {
      ...workflow,
      cancel: store.cancel,
      teardown: store.teardown,
      history: store.history,
      inventory: store.inventory,
      verify: verifyBucket(
        store.verification,
        observeVerification ??
          (async (target, signal) => ({
            kind: "present",
            authority: "authoritative",
            coverage: "complete",
            observation: await provider.get(target, signal),
            observedAt: new Date(now()).toISOString(),
          })),
        workflow.qualifiesVerification,
      ),
    });
    const retry = retryApi(
      fixtureRetryOwner,
      bucketRetryActions(store.retry, provider, workflow.qualifies),
      now,
      (operation, proposal, session) =>
        store.retry.continuation(
          operation,
          proposal,
          session,
          workflow.qualifies,
        ),
    );
    const api = {
      fetch(request: Request) {
        return new URL(request.url).pathname.startsWith("/api/retry/")
          ? retry.fetch(request)
          : reviewApi.fetch(request);
      },
    };
    const schedule = bucketProvisioningSchedule(
      trigger,
      {
        ...store,
        async reserve(claim, qualifies) {
          await beforeReservation?.(claim);
          return store.reserve(claim, qualifies);
        },
      },
      provider,
      workflow.qualifies,
      provider.teardown,
    );
    return {
      api,
      schedule,
      recordRemoval: store.recordVerifiedRemoval,
      recordOwnerTeardownEvidence: store.recordOwnerTeardownEvidence,
    };
  }

  /** Bind independent owner intake with only the separate evidence-recording login. */
  function independentOwnerIntake() {
    const unavailable = async (): Promise<never> => {
      throw Error(
        "Independent evidence intake uses only the removal connection",
      );
    };
    const ledger = postgresBucketProvisioning(
      {
        read: unavailable,
        write: unavailable,
        settlement: unavailable,
        removal: connect(removal),
      },
      scope,
    );
    return ledger.recordOwnerTeardownEvidence;
  }

  /** Retain expired synthetic approvals with known timestamps and identifiers for pagination. */
  async function retainApprovals(
    entries: readonly { operation: string; startedAt: string }[],
  ) {
    for (const { operation, startedAt } of entries) {
      const name = `Fixture.History-${operation}`;
      await installer.query(
        `WITH retained AS (
            INSERT INTO berth_bucket.plan (id, tenancy, namespace, region, compartment,
              name, reviewed_at, expires_at, execution_expires_at, evidence, reviewed_activity)
            VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6::timestamptz - interval '1 minute',
              $6::timestamptz + interval '1 minute', $6::timestamptz + interval '1 minute', '{}', '{}') RETURNING id
          )
          INSERT INTO berth_bucket.operation (id, plan, tenancy, name, state, approved_at)
          SELECT $7, id, $1, $5, 'failed', $6 FROM retained`,
        [
          scope.tenancy,
          scope.namespace,
          scope.region,
          scope.compartment,
          name,
          startedAt,
          operation,
        ],
      );
    }
  }

  return {
    /** Recreate the local application's refresh workflow on fresh ledger connections. */
    nameRefresh(
      provider: NameRefreshProvider = {
        async discover() {
          throw Error("Unexpected synthetic discovery");
        },
        async list() {
          throw Error("Unexpected synthetic listing");
        },
      },
      refreshScope = scope,
      applicationScope = refreshScope,
    ) {
      const ledger = postgresBucketProvisioning(
        {
          write: connect(writer),
          read: connect(reader),
          settlement: connect(settlement),
          removal: connect(removal),
        },
        refreshScope,
        leaseMs,
        { nameRefresh: true },
      );
      return bucketNameRefresh(
        applicationScope,
        async (now) => {
          const source = await evidence.read("Fixture.Refresh", now);
          return {
            ...source,
            target: { ...source.target, namespace: refreshScope.namespace },
          };
        },
        ledger.nameRefresh,
        provider,
      );
    },
    restart,
    retainApprovals,
    independentOwnerIntake,
    now,
    /** Advance only the disposable ledger clock and the evidence time supplied from it. */
    advanceClock(milliseconds: number) {
      clockOffset += milliseconds;
    },
    /** Hold the dispatch table until a real reservation is waiting to insert. */
    async blockNameRefreshDispatch() {
      const client = await installer.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "LOCK TABLE berth_bucket.name_refresh_request IN SHARE MODE",
        );
      } catch (error) {
        client.release(true);
        throw error;
      }
      return {
        async waitUntilBlocked() {
          const cutoff = performance.now() + 2000;
          while (performance.now() < cutoff) {
            const waiting = await client.query(
              `SELECT FROM pg_locks WHERE relation = 'berth_bucket.name_refresh_request'::regclass
                AND mode = 'RowExclusiveLock' AND NOT granted`,
            );
            if (waiting.rowCount) return;
            await delay(5);
          }
          throw Error("Synthetic dispatch never waited for the database lock");
        },
        async release() {
          try {
            await client.query("ROLLBACK");
          } finally {
            client.release();
          }
        },
      };
    },
    /** Inspect retained provider receipts through the disposable database administrator. */
    async teardownReceipts(operation: string) {
      const { rows } = await installer.query(
        `SELECT step, provider_receipt FROM berth_bucket.teardown_request
          WHERE teardown = $1 AND provider_receipt IS NOT NULL ORDER BY step`,
        [operation],
      );
      return rows;
    },
    /** Inspect retained refresh receipt metadata through the disposable administrator. */
    async nameRefreshReceipts(attempt: string) {
      const { rows } = await installer.query<{ receipt: NameRefreshReceipt }>(
        `SELECT receipt FROM berth_bucket.name_refresh_request
          WHERE attempt = $1 AND receipt IS NOT NULL ORDER BY step`,
        [attempt],
      );
      return rows.map(({ receipt }) => receipt);
    },
    /** Exercise the independent login directly against attempted scheduled writes. */
    tryIndependentWrite(text: string) {
      return removal.query(text);
    },
    async close() {
      await Promise.all([
        writer.end(),
        reader.end(),
        removal.end(),
        settlement.end(),
      ]);
      try {
        await installer.query(`BEGIN;
          DROP SCHEMA berth_bucket CASCADE;
          DROP ROLE berth_bucket_fixture_writer, berth_bucket_fixture_reader, berth_bucket_fixture_removal, berth_bucket_fixture_settlement;
          COMMIT;`);
      } finally {
        await installer.end();
      }
    },
  };
}

/** Emulate one native gateway delivery outside the browser context. */
export function bucketScheduleRequest(
  delivery: string = randomUUID(),
  overrides: { header?: string; triggerId?: string; scheduledAt?: string } = {},
) {
  return new Request("http://127.0.0.1/scheduled", {
    method: "POST",
    headers: { "x-neon-trigger-invocation-id": overrides.header ?? delivery },
    body: JSON.stringify({
      version: 1,
      invocation_id: delivery,
      trigger: { type: "schedule", id: overrides.triggerId ?? trigger },
      data: { scheduled_at: overrides.scheduledAt ?? new Date().toISOString() },
    }),
  });
}
