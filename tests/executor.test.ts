import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { boundedObjectSdk } from "../src/providers/oci/client.ts";
import { nextPhase, runExecutor, timing } from "../src/trial/executor.ts";
import { executorStore } from "../src/trial/executor-store.ts";
import { syntheticSdk } from "../src/trial/executor-synthetic.ts";

const operation = "00000000-0000-4000-8000-000000000001";
const owner = "00000000-0000-4000-8000-000000000002";
const delivery = "1".repeat(64);
const unavailable = {
  message: "Executor state unavailable; reconcile without retry",
};

test("executor SQL differentiates named refusal and absent reports from malformed results", async () => {
  const store = (rows: Record<string, unknown>[]) =>
    executorStore({ query: async () => ({ rows }) });
  for (const rows of [
    [],
    [{ result: null }],
    [{ result: { kind: "private payload canary" } }],
    [
      {
        result: {
          kind: "claimed",
          claim: { operation, owner, generation: "1" },
        },
      },
    ],
    [
      {
        result: {
          kind: "claimed",
          claim: { operation, owner, generation: 1 },
          snapshot: {},
        },
      },
    ],
  ]) {
    await assert.rejects(
      store(rows).open(operation, owner, delivery),
      unavailable,
    );
  }
  for (const kind of ["terminal", "duplicate", "busy", "expired"]) {
    assert.deepEqual(
      await store([{ result: { kind } }]).open(operation, owner, delivery),
      { kind },
    );
  }
  assert.equal(await store([{ result: null }]).report(operation), null);
  await assert.rejects(store([]).report(operation), unavailable);
});

test("executor refuses malformed scope before dispatch and releases a valid claim after journal failure", async () => {
  const start = Date.now();
  const expiresAt = start + timing.expiryMs;
  const trial = {
    operation,
    compartment: "ocid1.compartment.oc1..synthetic",
    namespace: "berthsynthetic",
    region: "eu-frankfurt-1",
    digest: "a".repeat(64),
    marker: "00000000-0000-4000-8000-000000000003",
    bucket: `berth-${operation.replaceAll("-", "")}`,
    object_name: "trial.bin",
    started_at: new Date(start).toISOString(),
    expires_at: new Date(expiresAt).toISOString(),
    outcome: "active",
  };
  const snapshot = {
    trial,
    phase: "bucket",
    bucket: null,
    receipt: null,
    pending_upload: false,
    failed: false,
    cleanup_requested: false,
    object_removed: false,
    reason: null,
  };
  const options = {
    operation,
    delivery,
    expiresAt,
    sdk: () => assert.fail("invalid SQL must never reach the provider"),
  };
  const open = (claimOwner: unknown, row: unknown) => ({
    rows: [
      {
        result: {
          kind: "claimed",
          claim: { operation, owner: claimOwner, generation: "1" },
          snapshot: row,
        },
      },
    ],
  });
  const invalidOpen = async (row: unknown) =>
    runExecutor(
      {
        query: async (sql, values) => {
          assert.match(sql, /berth_executor\.open/);
          return open(values?.[1], row);
        },
      },
      options,
    );
  await assert.rejects(
    invalidOpen({ ...snapshot, cleanup_requested: "false" }),
    unavailable,
  );
  await assert.rejects(
    invalidOpen({ ...snapshot, trial: { ...trial, operation: owner } }),
    unavailable,
  );

  const calls: unknown[] = [];
  const result = await runExecutor(
    {
      query: async (sql, values) => {
        if (sql.includes("berth_executor.open"))
          return open(values?.[1], snapshot);
        const command = values?.[3];
        calls.push(
          sql.includes("berth_ledger.control") ||
            sql.includes("berth_executor.access")
            ? command
            : sql,
        );
        if (sql.includes("berth_ledger.control")) {
          if (command === "read")
            return {
              rows: [
                {
                  result: {
                    trial,
                    attempts: [
                      {
                        id:
                          delivery.slice(0, 8) +
                          "-1111-1111-1111-" +
                          "1".repeat(12),
                        operation,
                        generation: 1,
                        action: "invoke",
                        outcome: "private payload canary",
                      },
                    ],
                    requests: [],
                  },
                },
              ],
            };
        }
        return { rows: [{ result: null }] };
      },
    },
    options,
  );
  assert.deepEqual(result, { phase: "needs-reconciliation" });
  assert.deepEqual(calls, [
    "renew",
    "read",
    "failed",
    "reason",
    "finish",
    "release",
  ]);
});

test("creation ends at minute thirty and cleanup starts no later than hour three", () => {
  assert.equal(nextPhase("bucket", 0, 0, false), "bucket");
  assert.equal(nextPhase("object", 0, 1799999, false), "object");
  assert.equal(nextPhase("object", 0, 1800000, false), "cleanup");
  assert.equal(nextPhase("observe", 0, 10800000, false), "cleanup");
  assert.equal(nextPhase("bucket", 0, 14400000, false), "expired");
  assert.equal(nextPhase("object", 0, 100, true), "cleanup");
  assert.ok(timing.cadenceMs > timing.invocationMs + timing.deliveryMarginMs);
  assert.equal((timing.expiryMs - timing.cleanupMs) / timing.cadenceMs, 4);
});

test("synthetic SDK never accepts a real cloud target", () => {
  assert.throws(
    () =>
      syntheticSdk(
        {
          operation: "fake",
          namespace: "real",
          compartment: "real",
          bucket: "real",
          marker: "fake",
          region: "eu-frankfurt-1",
        },
        async () => ({ bucket: false, object: false }),
      ),
    /synthetic/,
  );
});

test("signed transport aborts a stalled response stream at the per-request deadline", async () => {
  let seen: AbortSignal | undefined;
  const sdk = boundedObjectSdk(
    { signHttpRequest() {} },
    new AbortController().signal,
    async (_url, init) => {
      seen = init?.signal ?? undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            seen?.addEventListener(
              "abort",
              () => controller.error(Error("aborted")),
              { once: true },
            );
          },
        }),
        { headers: { etag: "revision", "content-length": "1048576" } },
      );
    },
    20,
  );
  const keepAlive = setTimeout(() => {}, 1000);
  sdk.endpoint = "https://objectstorage.eu-frankfurt-1.oraclecloud.com";
  try {
    const result = await sdk.getObject({
      namespaceName: "fixture",
      bucketName: "fixture",
      objectName: "trial.bin",
    });
    const body = result.value;
    if (!("getReader" in body)) throw Error();
    await assert.rejects(body.getReader().read());
    assert.equal(seen?.aborted, true);
  } finally {
    clearTimeout(keepAlive);
    sdk.close();
  }
});

test("signing that crosses the creation cutoff cannot dispatch a write", async () => {
  let now = 100,
    sends = 0;
  const sdk = boundedObjectSdk(
    {
      async signHttpRequest() {
        now = 201;
      },
    },
    new AbortController().signal,
    async () => {
      sends++;
      return new Response(null);
    },
    5000,
    { creationDeadline: 200, now: () => now },
  );
  sdk.endpoint = "https://objectstorage.eu-frankfurt-1.oraclecloud.com";
  try {
    await assert.rejects(
      sdk.putObject({
        namespaceName: "fixture",
        bucketName: "fixture",
        objectName: "trial.bin",
        putObjectBody: new Uint8Array(1),
      }),
    );
    assert.equal(sends, 0);
  } finally {
    sdk.close();
  }
});

test("hosted proof rejects owner URLs and unexpected cloud credentials", async () => {
  const { executorEnvironment } = await import(
    "../src/trial/executor-hosted.ts"
  );
  const env = {
    DATABASE_URL: "postgresql://berth_runtime:fixture@fixture.neon.tech/neondb",
    DATABASE_URL_UNPOOLED:
      "postgresql://berth_runtime:fixture@fixture.neon.tech/neondb",
    BERTH_EXECUTOR_STARTED_AT: "1000",
    BERTH_EXECUTOR_EXPIRES_AT: "14401000",
    BERTH_EXECUTOR_OPERATION: "00000000-0000-4000-8000-000000000000",
    BERTH_EXECUTOR_MODE: "synthetic",
    BERTH_TRIAL_TOKEN: "x".repeat(32),
  };
  assert.ok(executorEnvironment(env).connection.includes("verify-full"));
  assert.ok(
    executorEnvironment({
      ...env,
      PGPASSWORD: "disabled-for-berth-probe",
    }).connection.includes("verify-full"),
  );
  assert.ok(
    executorEnvironment({ ...env, PGPASSWORD: "fixture" }).connection.includes(
      "verify-full",
    ),
  );
  for (const name of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"])
    assert.throws(() =>
      executorEnvironment({
        ...env,
        [name]: env.DATABASE_URL.replace("berth_runtime", "neondb_owner"),
      }),
    );
  for (const name of [
    "OCI_PRIVATE_KEY",
    "NEON_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
  ])
    assert.throws(() => executorEnvironment({ ...env, [name]: "forbidden" }));
});

test("hosted configuration failures expose only a fixed diagnostic code", async () => {
  const { default: hosted } = await import("../src/trial/executor-hosted.ts");
  const oldExpiry = process.env.BERTH_EXECUTOR_EXPIRES_AT;
  const oldKey = process.env.OCI_PRIVATE_KEY;
  try {
    process.env.BERTH_EXECUTOR_EXPIRES_AT = String(Date.now() + 60000);
    process.env.OCI_PRIVATE_KEY = "never-disclose-this-value";
    const response = await hosted.fetch(
      new Request("https://fixture.invalid/evidence", { method: "POST" }),
    );
    assert.deepEqual(await response.json(), {
      error: "executor-unavailable",
      reason: "Unexpected OCI credentials",
    });
  } finally {
    if (oldExpiry === undefined) delete process.env.BERTH_EXECUTOR_EXPIRES_AT;
    else process.env.BERTH_EXECUTOR_EXPIRES_AT = oldExpiry;
    if (oldKey === undefined) delete process.env.OCI_PRIVATE_KEY;
    else process.env.OCI_PRIVATE_KEY = oldKey;
  }
});

test("expired hosted root returns before parsing credentials or connecting", async () => {
  const { default: hosted } = await import("../src/trial/executor-hosted.ts");
  const old = process.env.BERTH_EXECUTOR_EXPIRES_AT;
  try {
    process.env.BERTH_EXECUTOR_EXPIRES_AT = "0";
    const response = await hosted.fetch(
      new Request("https://fixture.invalid/scheduled", { method: "POST" }),
    );
    assert.deepEqual(await response.json(), { phase: "expired" });
  } finally {
    if (old === undefined) delete process.env.BERTH_EXECUTOR_EXPIRES_AT;
    else process.env.BERTH_EXECUTOR_EXPIRES_AT = old;
  }
});

test("hosted connection remains open until scheduled execution settles", async (t) => {
  const { execute } = await import("../src/trial/executor-hosted.ts");
  let closed = false;
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {
    closed = true;
  });
  t.mock.method(Client.prototype, "query", async (sql: string) => {
    if (sql.includes("current_user")) return { rows: [{ restricted: true }] };
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(closed, false, "connection closed before claim response");
    return { rows: [{ result: { kind: "terminal" } }] };
  });
  const result = await execute(
    {
      connection: "postgresql://fixture.invalid/neondb",
      startedAt: Date.now(),
      expiresAt: Date.now() + 60000,
      operation: "fixture",
      token: "fixture",
    },
    "a".repeat(64),
  );
  assert.deepEqual(result, { phase: "terminal" });
  assert.equal(closed, true);
});

test("shared hosted deadline refuses another executor step before opening SQL", async () => {
  const { runExecutor } = await import("../src/trial/executor.ts");
  let calls = 0;
  const result = await runExecutor(
    {
      query: async () => {
        calls++;
        throw Error("must not connect");
      },
    },
    {
      operation: "fixture",
      delivery: "fixture",
      expiresAt: Date.now() + 10000,
      deadlineAt: Date.now() - 1,
      sdk: () => {
        throw Error("must not dispatch");
      },
    },
  );
  assert.deepEqual(result, { phase: "expired" });
  assert.equal(calls, 0);
});
