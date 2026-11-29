import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  admissionStatus,
  verifyAdmission,
} from "../src/trial/live-admission.ts";
import { liveEnvironment } from "../src/trial/live-environment.ts";
import { makeLiveHandler } from "../src/trial/live-hosted.ts";
import { executeLiveAdmission } from "../src/trial/live-runtime.ts";

const now = Date.now();
const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
const fingerprint =
  createHash("md5")
    .update(key.publicKey.export({ type: "spki", format: "der" }))
    .digest("hex")
    .match(/../g)
    ?.join(":") ?? "";
const env = {
  DATABASE_URL:
    "postgresql://berth_runtime:fixture@ep-fixture.neon.tech/neondb",
  DATABASE_URL_UNPOOLED:
    "postgresql://berth_runtime:fixture@ep-fixture.neon.tech/neondb",
  BERTH_EXECUTOR_MODE: "live",
  BERTH_PREVIEW_KEY: "b".repeat(40),
  BERTH_MONITORING_LIMIT: "20",
  BERTH_NEON_LIMIT: "40",
  BERTH_EXECUTOR_OPERATION: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  BERTH_EXECUTOR_STARTED_AT: String(now - 1000),
  BERTH_EXECUTOR_EXPIRES_AT: String(now - 1000 + 14400000),
  BERTH_TRIAL_TOKEN: "a".repeat(32),
  OCI_TENANCY_OCID: "ocid1.tenancy.oc1..fixture",
  OCI_USER_OCID: "ocid1.user.oc1..fixture",
  OCI_FINGERPRINT: fingerprint,
  OCI_PRIVATE_KEY: key.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString(),
  OCI_REGION: "eu-frankfurt-1",
  OCI_COMPARTMENT_OCID: "ocid1.compartment.oc1..fixture",
  OCI_NAMESPACE: "fixture",
};

test("live environment binds a matching private key and rejects ambient credentials and owner DB URLs", () => {
  assert.equal(liveEnvironment(env).operation, env.BERTH_EXECUTOR_OPERATION);
  for (const patch of [
    { OCI_ADMIN_KEY: "secret" },
    { NEON_API_KEY: "secret" },
    { OCI_FINGERPRINT: `${"00:".repeat(15)}00` },
    {
      OCI_PRIVATE_KEY: key.publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
    },
    {
      DATABASE_URL:
        "postgresql://neondb_owner:fixture@ep-fixture.neon.tech/neondb",
    },
    { BERTH_EXECUTOR_MODE: "synthetic" },
    { OCI_REGION: "https://attacker.invalid" },
  ])
    assert.throws(() => liveEnvironment({ ...env, ...patch }));
});

test("live handler rejects unauthenticated and expired requests before database or credential parsing", async () => {
  let calls = 0;
  const handler = makeLiveHandler(
    { ...env, OCI_PRIVATE_KEY: "invalid" },
    async () => {
      calls++;
      throw Error("private");
    },
    () => now,
  );
  assert.equal(
    (
      await handler.fetch(
        new Request("https://fixture/evidence", { method: "POST" }),
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await handler.fetch(
        new Request("https://fixture/scheduled", { method: "POST" }),
      )
    ).status,
    401,
  );
  const expired = makeLiveHandler(
    { ...env, BERTH_EXECUTOR_EXPIRES_AT: String(now) },
    async () => {
      calls++;
      throw Error();
    },
    () => now,
  );
  assert.deepEqual(
    await (await expired.fetch(new Request("https://fixture/evidence"))).json(),
    { phase: "expired" },
  );
  assert.equal(calls, 0);
});

test("live handler routes only fixed authenticated actions and redacts failures", async () => {
  const actions: string[] = [];
  const handler = makeLiveHandler(
    env,
    async (_e, action) => {
      actions.push(action);
      if (action === "cleanup") throw Error("private secret");
      return { phase: "bucket" };
    },
    () => now,
  );
  for (const path of ["evidence", "usage", "cleanup"]) {
    const response = await handler.fetch(
      new Request(`https://fixture/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.BERTH_TRIAL_TOKEN}` },
      }),
    );
    assert.equal(response.status, path === "cleanup" ? 503 : 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(!(await response.text()).includes("private secret"));
  }
  assert.deepEqual(actions, ["evidence", "usage", "cleanup"]);
  assert.equal(
    (
      await handler.fetch(
        new Request("https://fixture/submit", { method: "POST" }),
      )
    ).status,
    404,
  );
});

test("live admission refuses malformed SQL status before claiming or checking credentials", async () => {
  const e = liveEnvironment(env);
  const legacy = { admitted: false, verifiedAt: null, evidence: {} };
  const admitted = {
    ...legacy,
    admitted: true,
    authorizationVersion: 1,
    evidenceBound: true,
  };
  const result = (rows: Record<string, unknown>[]) => ({
    query: async (sql: string) => {
      assert.match(sql, /berth_executor\.admission_status/);
      return { rows };
    },
  });
  for (const rows of [
    [{ result: { ...admitted, admitted: "private payload canary" } }],
    [],
    [{ result: null }],
    [{ result: { ...admitted, evidenceBound: "true" } }],
    [{ result: { ...admitted, verifiedAt: "1000" } }],
    [{ result: { ...admitted, authorizationVersion: "1" } }],
  ]) {
    await assert.rejects(
      verifyAdmission(result(rows), e, async () =>
        assert.fail("bad status reached provider"),
      ),
      { message: "Admission state unavailable; reconcile without retry" },
    );
  }
  assert.deepEqual(
    await admissionStatus(result([{ result: legacy }]), e),
    legacy,
  );
  assert.equal(
    await verifyAdmission(result([{ result: admitted }]), e, async () =>
      assert.fail("admitted state must be reused"),
    ),
    true,
  );
});

test("live execution checks SQL identity and exact admitted target/window before opening execution", async () => {
  const { executeLive } = await import("../src/trial/live-runtime.ts");
  const e = liveEnvironment(env);
  const trial = {
    operation: e.operation,
    compartment: e.compartment,
    namespace: e.namespace,
    region: e.region,
    digest: "a".repeat(64),
    marker: "00000000-0000-4000-8000-000000000002",
    bucket: `berth-${e.operation.replaceAll("-", "")}`,
    object_name: "trial.bin",
    started_at: new Date(e.startedAt).toISOString(),
    expires_at: new Date(e.expiresAt).toISOString(),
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
  for (const patch of [
    { operation: "different" },
    { compartment: "different" },
    { namespace: "different" },
    { region: "different" },
    { expires_at: new Date(e.expiresAt + 1).toISOString() },
    { started_at: new Date(e.startedAt + 1).toISOString() },
  ]) {
    let closed = false,
      opened = false;
    await assert.rejects(
      executeLive(e, "scheduled", "delivery", {
        database: () => ({
          connect: async () => {},
          end: async () => {
            closed = true;
          },
          query: async (sql: string) => {
            if (sql.includes("AS restricted"))
              return { rows: [{ restricted: true }] };
            if (sql.includes("berth_executor.open")) opened = true;
            return {
              rows: [
                { result: { ...snapshot, trial: { ...trial, ...patch } } },
              ],
            };
          },
        }),
      }),
    );
    assert.equal(opened, false);
    assert.equal(closed, true);
  }
  let closed = false;
  const result = await executeLive(e, "scheduled", "delivery", {
    database: () => ({
      connect: async () => {},
      end: async () => {
        closed = true;
      },
      query: async (sql: string) => {
        assert.equal(closed, false);
        if (sql.includes("AS restricted"))
          return { rows: [{ restricted: true }] };
        if (sql.includes("berth_executor.admission_status"))
          return {
            rows: [
              {
                result: {
                  admitted: true,
                  verifiedAt: now,
                  evidence: {},
                  authorizationVersion: 1,
                  evidenceBound: true,
                },
              },
            ],
          };
        if (sql.includes("berth_executor.open")) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          assert.equal(closed, false);
          return { rows: [{ result: { kind: "terminal" } }] };
        }
        return { rows: [{ result: snapshot }] };
      },
    }),
  });
  assert.deepEqual(result, { phase: "terminal" });
  assert.equal(closed, true);
});

test("live execution refuses broad SQL privileges before reading the ledger", async () => {
  const { executeLive } = await import("../src/trial/live-runtime.ts");
  let queries = 0,
    closed = false;
  await assert.rejects(
    executeLive(liveEnvironment(env), "evidence", undefined, {
      database: () => ({
        connect: async () => {},
        end: async () => {
          closed = true;
        },
        query: async () => {
          queries++;
          return { rows: [{ restricted: false }] };
        },
      }),
    }),
    /privilege/,
  );
  assert.equal(queries, 1);
  assert.equal(closed, true);
});

test("live transports sign the fixed OCI identity and enforce the creation deadline", async () => {
  const { liveTransports } = await import("../src/trial/live-runtime.ts");
  const e = liveEnvironment(env);
  const requests: { url: string; authorization: string }[] = [];
  const transports = liveTransports(e, async (url, init) => {
    requests.push({
      url: String(url),
      authorization: new Headers(init?.headers).get("authorization") ?? "",
    });
    return new Response("[]", {
      headers: { "content-type": "application/json" },
    });
  });
  const sdk = transports.sdk(new AbortController().signal, now - 1);
  sdk.endpoint = `https://objectstorage.${e.region}.oraclecloud.com`;
  await assert.rejects(
    sdk.createBucket({
      namespaceName: e.namespace,
      createBucketDetails: { compartmentId: e.compartment, name: "fixture" },
    }),
  );
  assert.equal(requests.length, 0);
  await transports.usage(
    {
      namespace: "oci_objectstorage",
      query: "fixture",
      startTime: new Date(now - 3600000).toISOString(),
      endTime: new Date(now).toISOString(),
      resolution: "1h",
    },
    new AbortController().signal,
  );
  assert.equal(requests.length, 1);
  assert.ok(
    requests[0]?.url.startsWith(
      `https://telemetry.${e.region}.oraclecloud.com/`,
    ),
  );
  assert.ok(
    requests[0]?.authorization.includes(
      `${e.tenancy}/${e.user}/${e.fingerprint}`,
    ),
  );
});

test("live schedule forwards one gateway delivery without accepting manual bearer execution", async () => {
  const calls: string[] = [];
  const handler = makeLiveHandler(
    env,
    async (_e, action, delivery) => {
      calls.push(`${action}:${delivery}`);
      return { phase: "observe" };
    },
    () => now,
  );
  const body = JSON.stringify({
    version: 1,
    invocation_id: "fixture",
    trigger: { type: "schedule", id: "fixture-trigger" },
    data: { scheduled_at: new Date(now).toISOString() },
  });
  const rejected = await handler.fetch(
    new Request("https://fixture/scheduled", {
      method: "POST",
      body,
      headers: { authorization: `Bearer ${env.BERTH_TRIAL_TOKEN}` },
    }),
  );
  assert.equal(rejected.status, 401);
  const response = await handler.fetch(
    new Request("https://fixture/scheduled", {
      method: "POST",
      body,
      headers: { "x-neon-trigger-invocation-id": "fixture" },
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [
    `scheduled:${createHash("sha256").update("fixture").digest("hex")}`,
  ]);
  const override = await handler.fetch(
    new Request("https://fixture/cleanup", {
      method: "POST",
      body: JSON.stringify({ operation: "another" }),
      headers: { authorization: `Bearer ${env.BERTH_TRIAL_TOKEN}` },
    }),
  );
  assert.equal(override.status, 400);
  assert.equal(calls.length, 1);
});

test("live build descriptor keeps the schedule disabled and the synthetic root separate", async () => {
  const { liveFunction, liveSchedule, executorFunction } = await import(
    "../neon.ts"
  );
  assert.equal(liveFunction.source, "./src/trial/live-index.ts");
  assert.notEqual(liveFunction.source, executorFunction.source);
  assert.equal(liveSchedule.enabled, false);
  assert.equal(liveSchedule.function_slug, liveFunction.slug);
  assert.equal(liveSchedule.schedule.cron, "*/15 * * * *");
});

test("hosted preview reaches bounded API only after bearer authentication", async () => {
  let calls = 0;
  const handler = makeLiveHandler(
    env,
    async () => {
      throw Error("not executor work");
    },
    () => now,
    async (_e, request) => {
      calls++;
      assert.equal(new URL(request.request.url).pathname, "/preview");
      return Response.json({ preview: "fixture" });
    },
  );
  assert.equal(
    (
      await handler.fetch(
        new Request("https://fixture/preview", { method: "POST", body: "{}" }),
      )
    ).status,
    401,
  );
  assert.equal(calls, 0);
  assert.equal(
    (
      await handler.fetch(
        new Request("https://fixture/preview", {
          method: "POST",
          body: "{}",
          headers: {
            authorization: `Bearer ${env.BERTH_TRIAL_TOKEN}`,
            "content-type": "application/json",
          },
        }),
      )
    ).status,
    200,
  );
  assert.equal(calls, 1);
});

/** Model the gateway's non-null POST stream without relying on Content-Length. */
function streamedControl(
  path: string,
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
) {
  return new Request(`https://fixture/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.BERTH_TRIAL_TOKEN}`, ...headers },
    body,
    duplex: "half",
  } as RequestInit);
}

/** Exercise the same hosted composition used in production, with only external effects replaced. */
function liveAdmissionFixture(clock: () => number = () => now) {
  const calls = {
    credentialReads: 0,
    connections: 0,
    sql: 0,
    signedRequests: 0,
  };
  const handler = makeLiveHandler(
    {
      ...env,
      get OCI_PRIVATE_KEY() {
        calls.credentialReads++;
        return env.OCI_PRIVATE_KEY;
      },
    },
    async () => assert.fail("admission reached executor work"),
    clock,
    (environment, request) =>
      executeLiveAdmission(environment, request, {
        database: () => ({
          connect: async () => {
            calls.connections++;
          },
          end: async () => {},
          query: async () => {
            calls.sql++;
            return { rows: [] };
          },
        }),
        fetch: async () => {
          calls.signedRequests++;
          return new Response();
        },
      }),
  );
  return { handler, calls };
}

test("live admission rejects malformed JSON before reading credentials or starting SQL", async () => {
  const { handler, calls } = liveAdmissionFixture();
  for (const [path, body] of [
    ["preview", '{"":true}'],
    ["preview", "[]"],
    ["preview", "{}".padEnd(2049, " ")],
    ["submit", '{"preview":[]}'],
    ["submit", '{"preview":"unsigned"}'],
    ["submit", '{"preview":"a.b","unexpected":true}'],
    ["submit", "{}"],
  ] as const) {
    const response = await handler.fetch(
      new Request(`https://fixture/${path}`, {
        method: "POST",
        body,
        headers: {
          authorization: `Bearer ${env.BERTH_TRIAL_TOKEN}`,
          "content-type": "application/json",
        },
      }),
    );
    assert.equal(response.status, 400, path);
    assert.deepEqual(await response.json(), {
      error: "invalid-request-or-preview",
    });
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  }
  assert.deepEqual(calls, {
    credentialReads: 0,
    connections: 0,
    sql: 0,
    signedRequests: 0,
  });
});

test("live admission checks deadline, abort and EOF before acquiring runtime ports", async () => {
  const expiresAt = Number(env.BERTH_EXECUTOR_EXPIRES_AT);
  for (const reason of ["expired while reading", "aborted", "no EOF"]) {
    let clock = reason === "no EOF" ? expiresAt - 25 : now;
    const { handler, calls } = liveAdmissionFixture(() => clock);
    const abort = new AbortController();
    let cancelled = false;
    let unread = true;
    const request = streamedControl(
      reason === "aborted" ? "submit" : "preview",
      new ReadableStream(
        {
          pull(controller) {
            if (unread) {
              unread = false;
              controller.enqueue(
                new TextEncoder().encode(
                  reason === "aborted" ? '{"preview":"a.b"}' : "{}",
                ),
              );
              return;
            }
            if (reason === "expired while reading") {
              clock = expiresAt;
              controller.close();
            }
            if (reason === "aborted") abort.abort();
            return new Promise(() => {});
          },
          cancel() {
            cancelled = true;
            return new Promise(() => {});
          },
        },
        { highWaterMark: 0 },
      ),
      { "content-type": "application/json" },
    );
    let guard: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        handler.fetch(new Request(request, { signal: abort.signal })),
        new Promise<never>((_, reject) => {
          guard = setTimeout(
            () => reject(Error("live admission waited on unfinished input")),
            1500,
          );
        }),
      ]);
      assert.equal(response.status, 400, reason);
      assert.deepEqual(await response.json(), {
        error: "invalid-request-or-preview",
      });
    } finally {
      clearTimeout(guard);
    }
    if (reason !== "expired while reading") assert.equal(cancelled, true);
    assert.deepEqual(calls, {
      credentialReads: 0,
      connections: 0,
      sql: 0,
      signedRequests: 0,
    });
  }
});

test("bodyless live controls recheck request abort before dispatch", async () => {
  let calls = 0;
  const abort = new AbortController();
  const handler = makeLiveHandler(
    env,
    async () => {
      calls++;
    },
    () => now,
  );
  const pending = handler.fetch(
    new Request("https://fixture/cleanup", {
      method: "POST",
      headers: { authorization: `Bearer ${env.BERTH_TRIAL_TOKEN}` },
      signal: abort.signal,
    }),
  );
  abort.abort();
  const response = await pending;
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "body-not-allowed" });
  assert.equal(calls, 0);
});

test("empty gateway streams reach all three fixed controls without trusting length headers", async () => {
  const actions: string[] = [];
  const handler = makeLiveHandler(
    env,
    async (_e, action) => {
      actions.push(action);
      return { action };
    },
    () => now,
  );
  for (const path of ["cleanup", "evidence", "usage"]) {
    const response = await handler.fetch(
      streamedControl(
        path,
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array());
            controller.close();
          },
        }),
        { "content-length": "999" },
      ),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { action: path });
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.deepEqual(actions, ["cleanup", "evidence", "usage"]);
});

test("nonempty control streams reject and cancel before work even with absent or zero length", async () => {
  let calls = 0;
  const handler = makeLiveHandler(
    env,
    async () => {
      calls++;
    },
    () => now,
  );
  for (const path of ["cleanup", "evidence", "usage"]) {
    for (const headers of [{}, { "content-length": "0" }]) {
      let cancelled = false;
      const response = await handler.fetch(
        streamedControl(
          path,
          new ReadableStream(
            {
              start(controller) {
                controller.enqueue(new Uint8Array(1024 * 1024));
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          headers,
        ),
      );
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "body-not-allowed" });
      assert.equal(cancelled, true);
    }
  }
  assert.equal(calls, 0);
});

test("unreadable locked and endlessly empty control streams fail closed with bounded inspection", async () => {
  let calls = 0;
  const handler = makeLiveHandler(
    env,
    async () => {
      calls++;
    },
    () => now,
  );
  const broken = new ReadableStream<Uint8Array>({
    pull() {
      throw Error("private-stream-detail");
    },
  });
  const locked = streamedControl("usage", new ReadableStream());
  const lock = locked.body?.getReader();
  let reads = 0,
    cancelled = false;
  const endless = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads++;
        controller.enqueue(new Uint8Array());
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  for (const request of [
    streamedControl("evidence", broken),
    locked,
    streamedControl("cleanup", endless),
  ]) {
    const response = await handler.fetch(request);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "body-not-allowed" });
  }
  lock?.releaseLock();
  assert.ok(reads <= 8);
  assert.equal(cancelled, true);
  assert.equal(calls, 0);
});

test("stalled input and cancellation cannot hold a control open indefinitely", async () => {
  let cancelled = false,
    calls = 0;
  const handler = makeLiveHandler(
    env,
    async () => {
      calls++;
    },
    () => now,
  );
  const response = await handler.fetch(
    streamedControl(
      "cleanup",
      new ReadableStream(
        {
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            cancelled = true;
            return new Promise(() => {});
          },
        },
        { highWaterMark: 0 },
      ),
    ),
  );
  assert.equal(response.status, 400);
  assert.equal(cancelled, true);
  assert.equal(calls, 0);
});

test("authentication and expiry precede control stream inspection and expiry is rechecked after reading", async () => {
  let reads = 0,
    calls = 0;
  const stream = () =>
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads++;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
  const handler = makeLiveHandler(
    env,
    async () => {
      calls++;
    },
    () => now,
  );
  const unauthorized = streamedControl("cleanup", stream(), {
    authorization: "invalid",
  });
  assert.equal((await handler.fetch(unauthorized)).status, 401);
  const expired = makeLiveHandler(
    env,
    async () => {
      calls++;
    },
    () => Number(env.BERTH_EXECUTOR_EXPIRES_AT),
  );
  assert.deepEqual(
    await (await expired.fetch(streamedControl("evidence", stream()))).json(),
    { phase: "expired" },
  );
  assert.equal(reads, 0);
  let clock = now;
  const crossing = makeLiveHandler(
    env,
    async () => {
      calls++;
    },
    () => clock,
  );
  const response = await crossing.fetch(
    streamedControl(
      "usage",
      new ReadableStream(
        {
          pull(controller) {
            clock = Number(env.BERTH_EXECUTOR_EXPIRES_AT);
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    ),
  );
  assert.deepEqual(await response.json(), { phase: "expired" });
  assert.equal(calls, 0);
});

test("aborting a pending control read cancels input without invoking work", async () => {
  const abort = new AbortController();
  let cancelled = false,
    calls = 0;
  const request = streamedControl(
    "cleanup",
    new ReadableStream(
      {
        pull() {
          abort.abort();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
  );
  const handler = makeLiveHandler(
    env,
    async () => {
      calls++;
    },
    () => now,
  );
  const response = await handler.fetch(
    new Request(request, { signal: abort.signal }),
  );
  assert.equal(response.status, 400);
  assert.equal(cancelled, true);
  assert.equal(calls, 0);
});

test("live evidence keeps historical allowance readings and rejects malformed retained exceptions before metering", async () => {
  const { executeLive } = await import("../src/trial/live-runtime.ts");
  const e = liveEnvironment(env);
  const checkedAt = Date.parse("2024-01-01T00:00:00Z");
  const unavailableMeter = {
    observed: "not-exposed",
    unit: "not-exposed",
    remaining: "unknown",
    knownInsufficient: false,
    coverage: "unavailable",
    sourceRef: "fixture-owner-reading",
    periodRef: "fixture-period",
    checkedAt,
  };
  const allowanceException = {
    version: "issue76-once-v1",
    issue: 76,
    approvalRef: "fixture-approval",
    unknownActivityAccepted: true,
    quotaFailureAccepted: true,
    ociFree: {
      status: "free-tier",
      source: "owner-console",
      checkedAt,
      evidence: "fixture-free-status",
      billingEvidence: "fixture-free-policy",
      billingReviewedAt: checkedAt,
    },
    meters: {
      neonSharedTransfer: { ...unavailableMeter, required: 1048576 },
      ociObjectRequests: { ...unavailableMeter, required: 200 },
      ociOutboundTransfer: { ...unavailableMeter, required: 1048576 },
      ociMonitoringIngestion: { ...unavailableMeter, required: 1 },
      ociMonitoringRetrieval: { ...unavailableMeter, required: 100 },
    },
  };
  const snapshot = {
    trial: {
      operation: e.operation,
      compartment: e.compartment,
      namespace: e.namespace,
      region: e.region,
      digest: "a".repeat(64),
      marker: "00000000-0000-4000-8000-000000000002",
      bucket: `berth-${e.operation.replaceAll("-", "")}`,
      object_name: "trial.bin",
      started_at: new Date(e.startedAt).toISOString(),
      expires_at: new Date(e.expiresAt).toISOString(),
      outcome: "succeeded",
    },
    phase: "cleanup",
    bucket: null,
    receipt: null,
    pending_upload: false,
    failed: false,
    cleanup_requested: true,
    object_removed: true,
    reason: null,
  };
  const feasibility = {
    mode: "free-plan-unknown-v1",
    policyVersion: "free-plan-v1",
    functionsUsage: "unknown",
    unknownAllowanceAccepted: true,
    manualRecoveryReady: true,
    verdict: "partial",
    functionsAllowance: "unknown",
    hardSpendingCap: false,
    scenario: "64x60-plus36x60-v1",
    scenarioCapacitySeconds: 6000,
    scenarioInvocations: 100,
    shutdownBy: e.expiresAt + 900000,
  };
  let metered = 0;
  const evidence = (value: unknown) =>
    makeLiveHandler(
      env,
      (runtime, action, delivery) =>
        executeLive(runtime, action, delivery, {
          fetch: async () => assert.fail("reading evidence reached provider"),
          database: () => ({
            connect: async () => {},
            end: async () => {},
            query: async (sql) => {
              if (sql.includes("AS restricted"))
                return { rows: [{ restricted: true }] };
              if (sql.includes("berth_executor.report"))
                return {
                  rows: [{ result: { ...snapshot, feasibility: value } }],
                };
              if (sql.includes("berth_executor.admission_status"))
                return {
                  rows: [
                    {
                      result: {
                        admitted: true,
                        verifiedAt: now,
                        evidence: {},
                        authorizationVersion: 1,
                        evidenceBound: true,
                      },
                    },
                  ],
                };
              assert.match(sql, /berth_executor[.]meter_http/);
              metered++;
              return { rows: [] };
            },
          }),
        }),
      () => now,
    ).fetch(
      new Request("https://fixture/evidence", {
        method: "POST",
        headers: { authorization: `Bearer ${env.BERTH_TRIAL_TOKEN}` },
      }),
    );
  for (const exception of [
    null,
    { ...allowanceException, meters: {} },
    {
      ...allowanceException,
      ociFree: {
        ...allowanceException.ociFree,
        checkedAt: "private payload canary",
      },
    },
    {
      ...allowanceException,
      meters: {
        ...allowanceException.meters,
        ociObjectRequests: {
          ...allowanceException.meters.ociObjectRequests,
          sourceRef: { private: "payload canary" },
        },
      },
    },
  ]) {
    const response = await evidence({
      ...feasibility,
      allowanceException: exception,
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "live-executor-unavailable",
    });
    assert.equal(metered, 0);
  }
  const unknownField = await evidence({
    ...feasibility,
    allowanceException,
    extra: "private payload canary",
  });
  assert.equal(unknownField.status, 503);
  assert.deepEqual(await unknownField.json(), {
    error: "live-executor-unavailable",
  });
  assert.equal(metered, 0);
  const response = await evidence({ ...feasibility, allowanceException });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).feasibility, {
    ...feasibility,
    allowanceException,
  });
  assert.equal(metered, 1);
});
