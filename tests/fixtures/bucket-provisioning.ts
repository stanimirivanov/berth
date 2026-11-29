import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import {
  bucketReviewFixtureApi,
  bucketReviewFixtureReader,
  fixtureTarget,
} from "../../scripts/bucket-review-fixtures.ts";
import type {
  BucketObservation,
  BucketProvider,
  BucketTarget,
} from "../../src/application/bucket-provisioning/contract.ts";
import { bucketProvisioning } from "../../src/application/bucket-provisioning/provisioning.ts";
import { bucketProvisioningSchedule } from "../../src/application/bucket-provisioning/scheduled.ts";
import type { BucketReviewReader } from "../../src/application/bucket-review/contract.ts";
import {
  type BucketDatabase,
  postgresBucketProvisioning,
} from "../../src/storage/postgres/bucket-provisioning.ts";

const scope = {
  ...fixtureTarget,
  compartment: "ocid1.compartment.oc1..bucketreviewfixture",
  namespace: "bucketReviewFixture",
};
const trigger = "fixture-bucket-provisioning";

/** A deliberate synthetic provider with no network, credential or object methods. */
export function bucketProviderFixture() {
  const observations = new Map<string, BucketObservation>();
  const calls: { action: "create" | "get"; target: BucketTarget }[] = [];
  const provider: BucketProvider = {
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
    async get(target) {
      calls.push({ action: "get", target });
      const result = observations.get(target.name);
      if (!result) throw Error("Synthetic absence");
      return result;
    },
  };
  return { provider, calls, observations };
}

/** Install the local schema on the explicitly selected disposable loopback database. */
export async function bucketProvisioningFixture(
  evidence: BucketReviewReader = bucketReviewFixtureReader,
  provider: BucketProvider = bucketProviderFixture().provider,
  leaseMs = 20_000,
) {
  const port = Number(process.env.BERTH_TEST_POSTGRES_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Set BERTH_TEST_POSTGRES_PORT to fresh loopback PostgreSQL");
  const pool = new Pool({
    host: "127.0.0.1",
    port,
    user: "postgres",
    database: "neondb",
    password: "berth-test-only",
    connectionTimeoutMillis: 4000,
    statement_timeout: 4000,
  });
  try {
    await pool.query(
      await readFile(
        process.cwd().endsWith("/ui")
          ? "../migrations/018_bucket_provisioning.sql"
          : "migrations/018_bucket_provisioning.sql",
        "utf8",
      ),
    );
  } catch (error) {
    await pool.end();
    throw error;
  }

  /** Acquire a fresh connection for each durable transaction and read. */
  async function connected<T>(
    work: (sql: BucketDatabase) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      return await work(client);
    } finally {
      client.release();
    }
  }

  /** Reconstruct the entire hosted composition while retaining only its injected dependencies. */
  function restart() {
    const store = postgresBucketProvisioning(connected, scope, leaseMs);
    const workflow = bucketProvisioning(scope, evidence, store);
    const api = bucketReviewFixtureApi(Date.now, {
      ...workflow,
      history: store.history,
      inventory: store.inventory,
    });
    const schedule = bucketProvisioningSchedule(
      trigger,
      store,
      provider,
      workflow.qualifies,
    );
    return { api, schedule, recordRemoval: store.recordVerifiedRemoval };
  }

  return {
    restart,
    async close() {
      await pool.query("DROP SCHEMA berth_bucket CASCADE");
      await pool.end();
    },
  };
}

/** Emulate one native gateway delivery outside the browser context. */
export function bucketScheduleRequest(delivery: string = randomUUID()) {
  return new Request("http://127.0.0.1/scheduled", {
    method: "POST",
    headers: { "x-neon-trigger-invocation-id": delivery },
    body: JSON.stringify({
      version: 1,
      invocation_id: delivery,
      trigger: { type: "schedule", id: trigger },
      data: { scheduled_at: new Date().toISOString() },
    }),
  });
}
