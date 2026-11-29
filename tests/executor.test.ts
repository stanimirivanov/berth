import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { boundedObjectSdk, bucketClient } from "../src/providers/oci/client.ts";
import { nextPhase, runExecutor, timing } from "../src/trial/executor.ts";
import { planReconciliation } from "../src/trial/executor-decisions.ts";
import { bucketLifecycle } from "../src/trial/executor-resources.ts";
import { executorStore } from "../src/trial/executor-store.ts";
import { syntheticSdk } from "../src/trial/executor-synthetic.ts";
import { makeLedger } from "../src/trial/ledger.ts";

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

test("executor checkpoint reads require a closed Alchemy state and exact bucket identity", async () => {
  const claim = { operation, owner, generation: "1" };
  const marker = "00000000-0000-4000-8000-000000000003";
  const attr = {
    id: "ocid1.bucket.oc1..fixture",
    etag: "opaque-etag",
    operation,
    marker,
  };
  const state = {
    resourceType: "Berth.OCI.Bucket",
    fqn: "bucket",
    logicalId: "bucket",
    instanceId: "fixture",
    providerVersion: 1,
    status: "created",
    downstream: [],
    bindings: [],
    props: { operation },
    attr,
  };
  const read = async (result: unknown) => {
    const store = executorStore({
      query: async (sql, values) => {
        assert.match(sql, /berth_executor[.]access/);
        assert.deepEqual(values, [operation, owner, "1", "get-state", "null"]);
        return { rows: [{ result }] };
      },
    });
    return store.bucketState(claim, marker);
  };
  const old = { props: { operation }, bindings: [], attr };
  assert.equal(await read(null), null);
  assert.deepEqual(
    (await read({ ...state, status: "deleting", attr: null }))?.attr,
    undefined,
  );
  assert.deepEqual(
    (await read({ ...state, status: "creating", attr: null }))?.attr,
    undefined,
  );
  assert.deepEqual(await read(state), { ...state, namespace: undefined });
  assert.deepEqual(await read({ ...state, status: "updating", old }), {
    ...state,
    namespace: undefined,
    status: "updating",
    old,
  });
  for (const result of [
    undefined,
    "private payload canary",
    {},
    { ...state, attr: { ...attr, marker: owner } },
    { ...state, attr: { ...attr, operation: owner } },
    { ...state, attr: { ...attr, etag: 123 } },
    { ...state, attr: { ...attr, extra: "private payload canary" } },
    { ...state, props: { operation: owner } },
    { ...state, status: "replaced" },
    { ...state, status: "updating", old: { ...old, bindings: [{}] } },
  ]) {
    await assert.rejects(read(result), unavailable);
  }
});

test("Alchemy refuses corrupted checkpoint state before provider work or presence recording", async () => {
  const claim = { operation, owner, generation: "1" };
  const intent = {
    operation,
    marker: "00000000-0000-4000-8000-000000000003",
    compartment: "ocid1.compartment.oc1..synthetic",
    namespace: "berthsynthetic",
    region: "eu-frankfurt-1",
    bucket: `berth-${operation.replaceAll("-", "")}`,
  };
  const store = executorStore({
    query: async (_sql, values) => {
      assert.deepEqual(values, [operation, owner, "1", "get-state", "null"]);
      return { rows: [{ result: "private payload canary" }] };
    },
  });
  const client = bucketClient(
    syntheticSdk(intent, async () =>
      assert.fail("unexpected synthetic request"),
    ),
    { dispatch: async () => assert.fail("malformed state reached dispatch") },
    intent.region,
  );
  await assert.rejects(
    bucketLifecycle(store, claim, intent, client, false, undefined, async () =>
      assert.fail("malformed state reached presence recording"),
    ),
    { _tag: "StateStoreError", message: "Executor state unavailable" },
  );
});

test("executor checkpoint writes and the synthetic service reject malformed SQL results", async () => {
  const claim = { operation, owner, generation: "1" };
  for (const result of [
    null,
    { bucket: true, object: true },
    { bucket: false, object: true },
    { bucket: "private payload canary", object: false },
    { bucket: true, object: false, extra: true },
  ]) {
    const store = executorStore({
      query: async () => ({ rows: [{ result }] }),
    });
    if (result === null) await store.access(claim, "delete-state");
    else await assert.rejects(store.access(claim, "delete-state"), unavailable);
    if (result?.bucket === true && result.object === true) {
      assert.deepEqual(await store.synthetic(claim), result);
      assert.deepEqual(await store.synthetic(claim, result), result);
      await assert.rejects(
        store.synthetic(claim, { bucket: true, object: false }),
        unavailable,
      );
    } else {
      await assert.rejects(store.synthetic(claim), unavailable);
    }
  }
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

const journalId = (number: number) =>
  `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

/** Pass synthetic prior-generation rows through the production journal decoder. */
async function readExecutorJournal(
  attempts: { id: string; action: string; outcome?: string }[],
  requests: {
    id: string;
    attempt: string;
    mutation: boolean;
    outcome?: string;
  }[],
) {
  const identity = { operation, generation: 1 };
  const ledger = makeLedger({
    query: async () => ({
      rows: [
        {
          result: {
            trial: { operation },
            attempts: attempts.map((entry) => ({
              ...identity,
              outcome: "open",
              ...entry,
            })),
            requests: requests.map((entry) => ({
              ...identity,
              outcome: "unresolved",
              ...entry,
            })),
          },
        },
      ],
    }),
  });
  return ledger.read({ operation, owner, generation: "2" });
}

test("reconciliation retires interrupted reads before verifying an unresolved create", async () => {
  const inspect = journalId(6);
  const create = journalId(7);
  const createRequest = journalId(8);
  const readRequest = journalId(9);
  const otherRead = journalId(10);
  const journal = await readExecutorJournal(
    [
      { id: inspect, action: "inspect" },
      { id: create, action: "create_bucket" },
    ],
    [
      { id: otherRead, attempt: inspect, mutation: false },
      { id: createRequest, attempt: create, mutation: true },
      { id: readRequest, attempt: inspect, mutation: false },
    ],
  );
  assert.deepEqual(planReconciliation(journal, false), {
    interruptedReads: [otherRead, readRequest],
    recoverBucket: true,
    pendingMutations: [
      { id: createRequest, attempt: create, action: "create_bucket" },
    ],
  });
});

test("reconciliation recovers a missing bucket checkpoint only for a possible or settled create", async () => {
  const create = journalId(7);
  for (const outcome of ["succeeded", "rejected"]) {
    const attemptOutcome = outcome === "succeeded" ? "succeeded" : "failed";
    const journal = await readExecutorJournal(
      [{ id: create, action: "create_bucket", outcome: attemptOutcome }],
      [{ id: journalId(8), attempt: create, mutation: true, outcome }],
    );
    assert.deepEqual(planReconciliation(journal, false), {
      interruptedReads: [],
      recoverBucket: outcome === "succeeded",
      pendingMutations: [],
    });
    assert.equal(planReconciliation(journal, true).recoverBucket, false);
  }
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

test("signed SDK aborts a stalled signer before it can send a write", async () => {
  const execution = new AbortController();
  const signing = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let sends = 0;
  const sdk = boundedObjectSdk(
    {
      signHttpRequest() {
        entered.resolve();
        return signing.promise;
      },
    },
    execution.signal,
    async () => {
      sends++;
      return new Response(null);
    },
    5000,
    { creationDeadline: Date.now() + 5000 },
  );
  sdk.endpoint = "https://objectstorage.eu-frankfurt-1.oraclecloud.com";
  try {
    const pending = sdk.putObject({
      namespaceName: "fixture",
      bucketName: "fixture",
      objectName: "trial.bin",
      putObjectBody: new Uint8Array(1),
    });
    await entered.promise;
    execution.abort();
    assert.equal(
      await Promise.race([
        pending.then(
          () => "accepted",
          () => "aborted",
        ),
        new Promise((resolve) => setTimeout(resolve, 100, "still waiting")),
      ]),
      "aborted",
    );
    signing.reject(Error("late signing failure"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sends, 0);
  } finally {
    signing.resolve();
    sdk.close();
  }
});

test("signed SDK keeps a definite provider refusal even when error body cancellation stalls", async () => {
  let sends = 0;
  const sdk = boundedObjectSdk(
    { signHttpRequest() {} },
    new AbortController().signal,
    async () => {
      sends++;
      return new Response(
        new ReadableStream<Uint8Array>({
          cancel: () => new Promise(() => {}),
        }),
        { status: 412 },
      );
    },
  );
  sdk.endpoint = "https://objectstorage.eu-frankfurt-1.oraclecloud.com";
  try {
    assert.equal(
      await Promise.race([
        sdk
          .deleteObject({
            namespaceName: "fixture",
            bucketName: "fixture",
            objectName: "trial.bin",
            ifMatch: "fixture-revision",
          })
          .then(
            () => "accepted",
            (error) => error.statusCode,
          ),
        new Promise((resolve) => setTimeout(resolve, 100, "still waiting")),
      ]),
      412,
    );
    assert.equal(sends, 1);
  } finally {
    sdk.close();
  }
});

test("signed SDK aborts JSON consumption from a noncooperative response", async () => {
  const execution = new AbortController();
  const reading = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        reading.resolve();
        return new Promise(() => {});
      },
      cancel: () => new Promise(() => {}),
    },
    { highWaterMark: 0 },
  );
  const sdk = boundedObjectSdk(
    { signHttpRequest() {} },
    execution.signal,
    async () => new Response(body),
  );
  sdk.endpoint = "https://objectstorage.eu-frankfurt-1.oraclecloud.com";
  try {
    const pending = sdk.listBuckets({
      namespaceName: "fixture",
      compartmentId: "ocid1.compartment.oc1..fixture",
    });
    await reading.promise;
    execution.abort();
    assert.equal(
      await Promise.race([
        pending.then(
          () => "accepted",
          () => "aborted",
        ),
        new Promise((resolve) => setTimeout(resolve, 100, "still waiting")),
      ]),
      "aborted",
    );
    assert.equal(body.locked, false);
  } finally {
    sdk.close();
  }
});

test("SDK timeout after a write dispatch cannot turn a late success into a settled response", async () => {
  const execution = new AbortController();
  const dispatched = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  let sends = 0;
  const sdk = boundedObjectSdk(
    { signHttpRequest() {} },
    execution.signal,
    () => {
      sends++;
      dispatched.resolve();
      return late.promise;
    },
    5000,
    { creationDeadline: Date.now() + 5000 },
  );
  sdk.endpoint = "https://objectstorage.eu-frankfurt-1.oraclecloud.com";
  try {
    const pending = sdk.putObject({
      namespaceName: "fixture",
      bucketName: "fixture",
      objectName: "trial.bin",
      putObjectBody: new Uint8Array(1),
    });
    await dispatched.promise;
    execution.abort();
    const result = await Promise.race([
      pending.then(
        () => "accepted",
        (error) => error.message,
      ),
      new Promise((resolve) => setTimeout(resolve, 100, "still waiting")),
    ]);
    assert.equal(result, "OCI transport send failed");
    late.resolve(new Response(null, { status: 200 }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sends, 1);
  } finally {
    sdk.close();
  }
});
