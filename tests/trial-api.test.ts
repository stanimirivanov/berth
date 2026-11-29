import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { qualifyFunctions } from "../scripts/functions-headroom.ts";
import { makeTrialApi } from "../src/trial/api.ts";
import type { TrialIntent, TrialRecord } from "../src/trial/ledger.ts";
import { config, evidence, now } from "./fakes/admission.ts";

const token = "a".repeat(40);

function fixture(preparedWindow?: {
  operation: string;
  startedAt: number;
  expiresAt: number;
}) {
  let headroom: unknown = evidence,
    credentials = true,
    starts = 0,
    cleanup = 0,
    time = now,
    verifyDelay = 0,
    failStart = false;
  const records = new Map<string, TrialRecord>();
  const handler = makeTrialApi({
    token,
    previewKey: "b".repeat(40),
    configuration: preparedWindow ? { ...config, neonLimit: 64 } : config,
    ...(preparedWindow
      ? { operation: preparedWindow.operation, preparedWindow }
      : {}),
    now: () => time,
    headroom: async () => headroom,
    verifyCredentials: async () => {
      time += verifyDelay;
      return credentials;
    },
    ledger: {
      async start(i: TrialIntent) {
        starts++;
        let r = records.get(i.operation);
        if (!r) {
          r = {
            ...i,
            marker: "00000000-0000-4000-8000-000000000002",
            bucket: `berth-${i.operation.replaceAll("-", "")}`,
            object_name: "trial.bin",
            outcome: "active",
            started_at: new Date(now).toISOString(),
            expires_at: new Date(now + 14400000).toISOString(),
          };
          records.set(i.operation, r);
        }
        if (failStart) throw Error("private-canary");
        return r;
      },
    },
    async admitCleanup(operation) {
      cleanup++;
      if (!records.has(operation)) throw Error("private-canary");
      return { operation, status: "cleanup-requested" };
    },
  });
  return {
    handler,
    records,
    set failStart(value: boolean) {
      failStart = value;
    },
    set time(value: number) {
      time = value;
    },
    set verifyDelay(value: number) {
      verifyDelay = value;
    },
    get starts() {
      return starts;
    },
    get cleanup() {
      return cleanup;
    },
    set headroom(value: unknown) {
      headroom = value;
    },
    set credentials(value: boolean) {
      credentials = value;
    },
  };
}

function request(route: string, body: unknown = {}, auth = token) {
  return new Request(`https://trial.invalid/${route}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${auth}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("authenticated preview is exact and read-only; submission reuses the previewed operation", async () => {
  const f = fixture();
  assert.equal(
    (await f.handler.fetch(request("preview", {}, "wrong"))).status,
    401,
  );
  const preview = await (await f.handler.fetch(request("preview"))).json();
  assert.equal(f.starts, 0);
  assert.equal(preview.proposal.object.bytes, 1048576);
  assert.equal(preview.coverage, "partial-owner-attested");
  assert.equal(preview.hardSpendingCap, false);
  const a = await (
    await f.handler.fetch(request("submit", { preview: preview.preview }))
  ).json();
  const b = await (
    await f.handler.fetch(request("submit", { preview: preview.preview }))
  ).json();
  assert.equal(a.operation, b.operation);
  assert.equal(f.records.size, 1);
  assert.equal(a.runtimeExpiresAt, a.deploymentExpiresAt);
});
test("target/action injection invalid credentials and tampered preview never submit", async () => {
  const f = fixture();
  for (const body of [
    { region: "other" },
    { action: "delete" },
    { token: "private-canary" },
  ])
    assert.equal((await f.handler.fetch(request("preview", body))).status, 400);
  f.credentials = false;
  assert.equal((await f.handler.fetch(request("preview"))).status, 403);
  f.credentials = true;
  const p = await (await f.handler.fetch(request("preview"))).json();
  assert.equal(
    (await f.handler.fetch(request("submit", { preview: `${p.preview}x` })))
      .status,
    400,
  );
  assert.equal(
    (
      await f.handler.fetch(
        request("submit", { preview: p.preview, compartment: "other" }),
      )
    ).status,
    400,
  );
  assert.equal(f.starts, 0);
});
test("stale or missing headroom blocks creation but cannot block owned cleanup admission", async () => {
  const f = fixture();
  const p = await (await f.handler.fetch(request("preview"))).json();
  const submitted = await (
    await f.handler.fetch(request("submit", { preview: p.preview }))
  ).json();
  f.headroom = undefined;
  f.credentials = false;
  assert.equal(
    (await f.handler.fetch(request("submit", { preview: p.preview }))).status,
    409,
  );
  assert.equal(
    (
      await f.handler.fetch(
        request("cleanup", { operation: submitted.operation }),
      )
    ).status,
    202,
  );
  assert.equal(f.cleanup, 1);
  const failure = await f.handler.fetch(
    request("cleanup", { operation: "00000000-0000-4000-8000-000000000000" }),
  );
  assert.equal(failure.status, 503);
  assert.equal((await failure.text()).includes("private-canary"), false);
});

test("preview expires during credential verification and is never submitted", async () => {
  const f = fixture();
  const p = await (await f.handler.fetch(request("preview"))).json();
  f.verifyDelay = 300000;
  assert.equal(
    (await f.handler.fetch(request("submit", { preview: p.preview }))).status,
    400,
  );
  assert.equal(f.starts, 0);
});
test("oversized envelopes and backend errors never leak sentinels or accept arbitrary fields", async () => {
  const f = fixture();
  const huge = await f.handler.fetch(
    request("preview", { secret: "private-canary".repeat(200) }),
  );
  assert.equal(huge.status, 400);
  assert.equal((await huge.text()).includes("private-canary"), false);
  const query = new Request("https://trial.invalid/preview?target=foreign", {
    method: "POST",
  });
  assert.equal((await f.handler.fetch(query)).status, 404);
  assert.equal(
    (await f.handler.fetch(request("cleanup", { operation: "bad" }))).status,
    400,
  );
});

test("uncertain submission returns only the stable operation for reconciliation", async () => {
  const f = fixture();
  const p = await (await f.handler.fetch(request("preview"))).json();
  f.failStart = true;
  const response = await f.handler.fetch(
    request("submit", { preview: p.preview }),
  );
  assert.equal(response.status, 503);
  const result = await response.json();
  assert.equal(result.operation, [...f.records.keys()][0]);
  assert.equal(JSON.stringify(result).includes("private-canary"), false);
  f.failStart = false;
  const repeated = await f.handler.fetch(
    request("submit", { preview: p.preview }),
  );
  assert.equal(repeated.status, 202);
  assert.equal(f.records.size, 1);
});

test("private usage reports bypass creation headroom and never invoke cloud ports", async () => {
  let reads = 0;
  const operation = "00000000-0000-4000-8000-000000000001";
  const handler = makeTrialApi({
    token,
    previewKey: "b".repeat(40),
    configuration: config,
    headroom: async () => {
      throw Error("must not collect");
    },
    verifyCredentials: async () => {
      throw Error("must not contact OCI");
    },
    ledger: {
      start: async () => {
        throw Error();
      },
    },
    admitCleanup: async () => {
      throw Error();
    },
    readUsage: async (op) => {
      reads++;
      return {
        operation: op,
        evidence: "inconclusive",
        coverage: "bucket-operational-not-billing",
        providerHardCap: false,
        threshold: { bytes: 2097152, warningPercent: 50, enforcement: "app" },
        history: [],
        warnings: [],
        uploadedAt: null,
        closedAt: null,
        secret: "private-canary",
      };
    },
  });
  assert.equal(
    (await handler.fetch(request("usage", { operation }, "wrong"))).status,
    401,
  );
  assert.equal(reads, 0);
  assert.equal(
    (await handler.fetch(request("usage", { operation, extra: true }))).status,
    400,
  );
  const response = await handler.fetch(request("usage", { operation }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.evidence, "inconclusive");
  assert.equal(body.providerHardCap, false);
  assert.equal(body.secret, undefined);
  assert.equal(reads, 1);
});

test("read-only usage failures have a fixed diagnostic without uncertain-mutation claims", async () => {
  const operation = "00000000-0000-4000-8000-000000000001";
  const handler = makeTrialApi({
    token,
    previewKey: "b".repeat(40),
    configuration: config,
    headroom: async () => {
      throw Error();
    },
    verifyCredentials: async () => false,
    ledger: {
      start: async () => {
        throw Error();
      },
    },
    admitCleanup: async () => {
      throw Error();
    },
    readUsage: async () => {
      throw Error("private-canary");
    },
  });
  const response = await handler.fetch(request("usage", { operation }));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "usage-unavailable",
    operation,
  });
});

test("prepared API previews bind one fixed operation and reject previews from another deployment", async () => {
  const operation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const options = {
    token,
    previewKey: "b".repeat(40),
    configuration: config,
    headroom: async () => evidence,
    verifyCredentials: async () => true,
    now: () => now,
    ledger: {
      start: async () => {
        throw Error("must not start");
      },
    },
    admitCleanup: async () => ({
      operation,
      status: "cleanup-requested" as const,
    }),
    operation,
  };
  const handler = makeTrialApi(options);
  const preview = await (await handler.fetch(request("preview"))).json();
  assert.equal(
    preview.proposal.bucket.name,
    `berth-${operation.replaceAll("-", "")}`,
  );
  const changedBinding = makeTrialApi({
    ...options,
    binding: "changed-key-or-window",
  });
  assert.equal(
    (
      await changedBinding.fetch(
        request("submit", { preview: preview.preview }),
      )
    ).status,
    400,
  );
  const other = makeTrialApi({
    ...options,
    operation: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  });
  assert.equal(
    (await other.fetch(request("submit", { preview: preview.preview }))).status,
    400,
  );
});

test("offline Functions qualification cannot replace configured admission headroom", async () => {
  const f = fixture();
  f.headroom = qualifyFunctions(
    {
      checkedAt: now,
      probe: { clientMs: 2252, handlerMs: 1547, unit: "milliseconds" },
      history: { source: "client-log", complete: false, truncated: true },
    },
    now,
  );
  assert.equal((await f.handler.fetch(request("preview"))).status, 409);
  assert.equal(f.starts, 0);
});

test("exception preview and submit disclose partial feasibility without invented quota", async () => {
  const prepared = {
    operation: "00000000-0000-4000-8000-000000000055",
    startedAt: now,
    expiresAt: now + 14400000,
  };
  const f = fixture(prepared);
  const {
    neonInvocations: _i,
    neonComputeSeconds: _c,
    measuredComputeSeconds: _m,
    ...other
  } = evidence;
  f.headroom = {
    ...other,
    functionsMode: "free-functions-one-trial",
    functionsException: {
      ...prepared,
      unknownAllowanceAccepted: true,
      partialVerdictAccepted: true,
      exclusiveProjectUse: true,
      manualRecoveryReady: true,
      otherServicesEvidence: "owner-review",
      shutdownBy: prepared.expiresAt + 900000,
      probeClientMs: 2252,
      scenario: "64x60-plus36x60-v1",
    },
  };
  const preview = await f.handler.fetch(request("preview"));
  assert.equal(preview.status, 200);
  const body = await preview.json();
  assert.equal(body.feasibility.verdict, "partial");
  assert.equal(body.feasibility.functionsAllowance, "unknown");
  assert.equal(body.proposal.budgets.neonInvocations, 64);
  assert.equal(body.feasibility.scenarioCapacitySeconds, 6000);
  const submitted = await f.handler.fetch(
    request("submit", { preview: body.preview }),
  );
  assert.equal(submitted.status, 202);
  assert.equal((await submitted.json()).feasibility.verdict, "partial");
  assert.equal(f.starts, 1);
  f.headroom = null;
  assert.equal(
    (
      await f.handler.fetch(
        request("cleanup", { operation: prepared.operation }),
      )
    ).status,
    202,
  );
});

test("live exception refuses deployment without durable migration qualification", async () => {
  const { liveAdmissionApi } = await import("../src/trial/live-admission.ts");
  const startedAt = Date.now() - 1000,
    expiresAt = startedAt + 14400000;
  const e = {
    ...config,
    neonLimit: 64,
    operation: "00000000-0000-4000-8000-000000000055",
    startedAt,
    expiresAt,
    tenancy: "fixture",
    user: "fixture",
    fingerprint: "fixture",
    token,
    previewKey: "b".repeat(40),
    privateKey: "unused",
    connection: "unused",
  };
  const {
    neonInvocations: _i,
    neonComputeSeconds: _c,
    measuredComputeSeconds: _m,
    ...other
  } = evidence;
  const input = {
    ...other,
    checkedAt: Date.now(),
    iamCheckedAt: Date.now(),
    iamReviewed: true,
    functionsMode: "free-functions-one-trial",
    functionsException: {
      operation: e.operation,
      startedAt,
      expiresAt,
      unknownAllowanceAccepted: true,
      partialVerdictAccepted: true,
      exclusiveProjectUse: true,
      manualRecoveryReady: true,
      otherServicesEvidence: "owner-review",
      shutdownBy: expiresAt + 900000,
      probeClientMs: 2252,
      scenario: "64x60-plus36x60-v1",
    },
  };
  const api = liveAdmissionApi(
    {
      query: async () => ({
        rows: [
          {
            result: {
              admitted: false,
              verifiedAt: Date.now(),
              evidence: input,
            },
          },
        ],
      }),
    },
    e,
    async () => true,
  );
  assert.equal((await api.fetch(request("preview"))).status, 409);
});

test("live preview rejects owner evidence drift away from a consumed exception", async () => {
  const { liveAdmissionApi } = await import("../src/trial/live-admission.ts");
  const startedAt = Date.now() - 1000;
  const e = {
    ...config,
    operation: "00000000-0000-4000-8000-000000000055",
    startedAt,
    expiresAt: startedAt + 14400000,
    token,
    previewKey: "b".repeat(40),
    tenancy: "fixture",
    user: "fixture",
    fingerprint: "fixture",
    privateKey: "unused",
    connection: "unused",
  };
  const api = liveAdmissionApi(
    {
      query: async () => ({
        rows: [
          {
            result: {
              admitted: false,
              verifiedAt: Date.now(),
              authorizationVersion: 1,
              evidenceBound: false,
              evidence: {
                ...evidence,
                checkedAt: Date.now(),
                iamCheckedAt: Date.now(),
                iamReviewed: true,
              },
              feasibility: {
                mode: "free-functions-one-trial",
                verdict: "partial",
                functionsAllowance: "unknown",
                shutdownBy: e.expiresAt + 900000,
              },
            },
          },
        ],
      }),
    },
    e,
    async () => true,
  );
  assert.equal((await api.fetch(request("preview"))).status, 409);
});

test("a continuation preview signs the approved saved bucket, not the name derived from its new operation", async () => {
  const child = "ceca60d9-c885-4b53-8abf-579163888140";
  const savedBucket = "berth-62ebd91460894e4181a475081cb1cef3";
  const make = (bucket: string) =>
    makeTrialApi({
      operation: child,
      preparedWindow: {
        operation: child,
        startedAt: now,
        expiresAt: now + 14400000,
      },
      preparedBucket: bucket,
      token,
      previewKey: "b".repeat(40),
      configuration: config,
      now: () => now,
      headroom: async () => evidence,
      verifyCredentials: async () => true,
      ledger: {
        async start(intent) {
          return {
            ...intent,
            marker: child,
            bucket,
            object_name: "trial.bin",
            outcome: "active",
            started_at: new Date(now).toISOString(),
            expires_at: new Date(now + 14400000).toISOString(),
          };
        },
      },
      admitCleanup: async () => assert.fail("unexpected cleanup"),
    });
  const request = (path: string, body: object) =>
    new Request(`https://fixture.invalid${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const api = make(savedBucket);
  const preview = await api.fetch(request("/preview", {}));
  assert.equal(preview.status, 200);
  const document = await preview.json();
  assert.equal(document.proposal.bucket.name, savedBucket);
  assert.equal(
    (
      await make("berth-00000000000040008000000000000001").fetch(
        request("/submit", { preview: document.preview }),
      )
    ).status,
    400,
  );
  assert.equal(
    (await api.fetch(request("/submit", { preview: document.preview }))).status,
    202,
  );
});

test("an empty property name is still invalid in an exact empty preview", async () => {
  const f = fixture();
  assert.equal(
    (await f.handler.fetch(request("preview", { "": true }))).status,
    400,
  );
});

test("manual JSON controls reject a stalled EOF or cancellation hook before accessing a port", async () => {
  const f = fixture();
  const controller = new AbortController();
  const pending = f.handler.fetch(
    new Request("https://trial.invalid/preview", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new TextEncoder().encode("{"));
        },
        cancel() {
          return new Promise(() => {});
        },
      }),
      duplex: "half",
      signal: controller.signal,
    } as RequestInit),
  );
  controller.abort();
  assert.equal(
    await Promise.race([
      pending.then((response) => response.status),
      delay(100, "waiting for EOF"),
    ]),
    400,
  );
});
