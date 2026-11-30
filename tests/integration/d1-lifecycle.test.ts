import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { after, before, beforeEach, type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

import pg from "pg";
import { d1ScheduleFunction, d1ScheduleTrigger } from "../../neon.ts";
import type { D1OwnedReceipt } from "../../src/application/d1/contract.ts";
import {
  type D1OwnerRemovalEvidence,
  d1Lifecycle,
} from "../../src/application/d1/lifecycle.ts";
import { hostedD1Schedule } from "../../src/managed-d1/host.ts";
import { d1Management } from "../../src/providers/cloudflare/d1-management.ts";
import {
  postgresD1Ledger,
  postgresD1OwnerEvidence,
  postgresD1ScheduleLedger,
} from "../../src/storage/postgres/d1-lifecycle.ts";

import {
  fixtureIdentity,
  fixturePassword,
  postgresAuthenticationFixture,
} from "../fakes/postgres-channel-binding.ts";

import {
  archiveHandler,
  nativeDelivery,
  neonTrigger,
  qualificationSettings,
  redirectQualificationSocket,
  stripPublicNeonHeaders,
  withEnvironment,
} from "../fixtures/d1-schedule.ts";

const accountId = "11111111111111111111111111111111";
const name = "berth-fixture-d1";
const uuid = "22222222-2222-4222-8222-222222222222";
const target = { accountId, name, uuid };
const collection = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database`;
const port = Number(process.env.BERTH_TEST_POSTGRES_PORT);
assert.ok(
  Number.isInteger(port) && port > 0 && port <= 65535,
  "A disposable loopback Postgres port is required",
);
const config = {
  host: "127.0.0.1",
  port,
  database: "neondb",
  password: "berth-test-only",
  ssl: false,
  connectionTimeoutMillis: 1500,
};
const administrator = new pg.Pool({
  ...config,
  user: "postgres",
  query_timeout: 1500,
});
const executor = new pg.Pool({ ...config, user: "berth_d1_executor" });
const ledger = postgresD1Ledger(executor);
const owner = new pg.Pool({ ...config, user: "berth_d1_owner_evidence" });
const schedulerConfig = {
  ...config,
  user: "berth_d1_scheduler",
  password: randomBytes(32).toString("base64url"),
};
const scheduler = new pg.Pool(schedulerConfig);
let installed = false;
let schedulerInstalled = false;

before(async () => {
  const schema = await readFile(
    new URL("../../../sql/d1-lifecycle.sql", import.meta.url),
    "utf8",
  );
  await administrator.query(schema);
  installed = true;
  await administrator.query(
    "ALTER ROLE berth_d1_executor WITH LOGIN PASSWORD 'berth-test-only'; ALTER ROLE berth_d1_owner_evidence WITH LOGIN PASSWORD 'berth-test-only'",
  );
  const existingApproval = provision();
  assert.equal(await ledger.authorizeProvisioning(existingApproval), true);
  const existingClaim = await ledger.begin(existingApproval.id);
  assert.ok(existingClaim);
  assert.equal(await ledger.reserve(existingClaim, "inventory"), true);
  const existingOccurrence = await nextOccurrence();
  await executor.query(
    "INSERT INTO berth_d1.schedule_receipt (delivery_hash, operation_id, scheduled_at) VALUES ($1, $2, $3)",
    ["a".repeat(64), existingApproval.id, existingOccurrence],
  );
  const approvalBeforeInstall = await ledger.history(existingApproval.id);
  const receiptsBeforeInstall = await scheduledReceipts();
  const scheduleRole = await readFile(
    new URL("../../../sql/d1-scheduler.sql", import.meta.url),
    "utf8",
  );
  await administrator.query(scheduleRole);
  schedulerInstalled = true;
  assert.deepEqual(
    await ledger.history(existingApproval.id),
    approvalBeforeInstall,
  );
  assert.deepEqual(await scheduledReceipts(), receiptsBeforeInstall);
  const { rows } = await administrator.query(`
    SELECT rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole,
      rolreplication, rolbypassrls, rolpassword IS NULL AS password_unset
    FROM pg_catalog.pg_authid WHERE rolname = 'berth_d1_scheduler'
  `);
  assert.deepEqual(rows, [
    {
      rolcanlogin: false,
      rolinherit: false,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
      password_unset: true,
    },
  ]);
  await administrator.query(
    `ALTER ROLE berth_d1_scheduler WITH LOGIN PASSWORD ${pg.escapeLiteral(schedulerConfig.password)}`,
  );
});
beforeEach(async () => {
  await administrator.query(
    "TRUNCATE berth_d1.schedule_receipt, berth_d1.request, berth_d1.operation",
  );
});
after(async () => {
  await executor.end();
  await owner.end();
  await scheduler.end();
  if (installed)
    await administrator.query(
      "DROP SCHEMA berth_d1 CASCADE; DROP ROLE berth_d1_executor, berth_d1_owner_evidence",
    );
  if (schedulerInstalled)
    await administrator.query("DROP ROLE berth_d1_scheduler");
  await administrator.end();
});

function success(result: unknown, metadata = {}) {
  return Response.json({ success: true, errors: [], result, ...metadata });
}

/** Simulate an authenticated, unfiltered page with an optional continuation. */
function listing(databases: unknown[], total = databases.length) {
  return success(databases, {
    result_info: {
      page: 1,
      per_page: 10,
      count: databases.length,
      total_count: total,
    },
  });
}

/** Capture exact provider dispatches independently of the application and ledger. */
function intercept(
  send: (
    url: string,
    method: string,
    signal: AbortSignal,
  ) => Response | Promise<Response>,
  token = "d1-executor-fixture",
) {
  const requests: string[] = [];
  const provider = d1Management({
    accountId,
    name,
    token,
    send: async (url, init) => {
      assert.equal(init.headers.Authorization, `Bearer ${token}`);
      requests.push(`${init.method} ${url}`);
      return send(url, init.method, init.signal);
    },
  });
  return { provider, requests };
}

/** Create a new explicit approval and a fixture-sized execution window. */
function provision() {
  return {
    id: randomUUID(),
    accountId,
    name,
    allowance: { accountId, plan: "free" } as const,
    opensAt: new Date(Date.now() - 1000).toISOString(),
    closesAt: new Date(Date.now() + 60_000).toISOString(),
    requestLimit: 3,
  };
}

/** Inspect only committed synthetic receipt digests and their approved operation. */
async function scheduledReceipts() {
  const { rows } = await administrator.query<{
    delivery_hash: string;
    operation_id: string;
    scheduled_at: Date;
  }>(
    "SELECT delivery_hash, operation_id, scheduled_at FROM berth_d1.schedule_receipt ORDER BY scheduled_at",
  );
  return rows;
}

/** Give the next synthetic occurrence a timestamp after the committed owner approval. */
async function nextOccurrence() {
  const stamp = new Date(Date.now() + 20).toISOString();
  await delay(25);
  return stamp;
}

/** Point the archive at the disposable scheduler login and the designated HTTP recorder. */
function archiveSettings(
  operationId: string,
  trigger: string,
  httpPort: number,
) {
  return {
    BERTH_D1_OPERATION_ID: operationId,
    BERTH_D1_TRIGGER_ID: trigger,
    BERTH_D1_FIXTURE_POSTGRES_PORT: String(port),
    BERTH_D1_FIXTURE_POSTGRES_PASSWORD: schedulerConfig.password,
    BERTH_D1_FIXTURE_HTTP_PORT: String(httpPort),
    BERTH_D1_FIXTURE_ACCOUNT_ID: undefined,
    BERTH_D1_FIXTURE_NAME: undefined,
  };
}

/** Enforce the database and D1 recorder as the only socket destinations during delivery. */
function observeBundleConnections(t: TestContext, httpPort: number) {
  const attempted: number[] = [];
  const rejected: { host: string | null; port: number | null }[] = [];
  const connect = Socket.prototype.connect;
  t.mock.method(
    Socket.prototype,
    "connect",
    function (this: Socket, ...args: unknown[]) {
      const [arg] = args;
      const endpoint = Array.isArray(arg) ? arg[0] : arg;
      const options =
        typeof endpoint === "number"
          ? { port: endpoint, host: args[1] }
          : endpoint;
      const target =
        typeof options === "object" && options !== null ? options : {};
      const host =
        "host" in target && typeof target.host === "string"
          ? target.host
          : null;
      const targetPort =
        "port" in target && typeof target.port === "number"
          ? target.port
          : null;
      if (
        host !== "127.0.0.1" ||
        (targetPort !== port && targetPort !== httpPort)
      ) {
        rejected.push({ host, port: targetPort });
        throw Error("Unexpected archive socket destination");
      }
      attempted.push(targetPort);
      return Reflect.apply(connect, this, args);
    },
  );
  return { attempted, rejected };
}

test("the emitted D1 qualification archive requires the exact branch, endpoint, trigger and verified SCRAM-PLUS", async (t) => {
  const load = await archiveHandler(t, "d1-neon-qualification");
  const identity = fixtureIdentity();
  const authorities = getCACertificates("default");
  t.after(() => setDefaultCACertificates(authorities));
  const { settings, times, trigger } = qualificationSettings(fixturePassword);
  const request = () =>
    nativeDelivery("isolated-fixture", times.first, { trigger });

  for (const mode of ["plain-scram", "scram-plus", "untrusted"] as const) {
    await t.test(mode, async (subtest) => {
      const fixture = await postgresAuthenticationFixture(
        identity,
        mode === "untrusted" ? "scram-plus" : mode,
      );
      subtest.after(() => fixture.close());
      setDefaultCACertificates(mode === "untrusted" ? [] : [identity.cert]);
      const attempts = redirectQualificationSocket(subtest, fixture.port, port);
      const handler = await load(settings);
      if (mode === "scram-plus") {
        assert.equal(
          (await handler.fetch(stripPublicNeonHeaders(request()))).status,
          401,
        );
        assert.equal(
          (
            await handler.fetch(
              nativeDelivery("unsigned-fixture", times.first, {
                header: null,
                trigger,
              }),
            )
          ).status,
          401,
        );
        assert.equal(
          (
            await handler.fetch(
              nativeDelivery("wrong-route", times.first, {
                path: "/scheduled?qualification=fixture",
                trigger,
              }),
            )
          ).status,
          404,
        );
        assert.equal(
          (
            await handler.fetch(
              nativeDelivery("other-trigger", times.first, {
                trigger: `trigger-${randomUUID()}`,
              }),
            )
          ).status,
          400,
        );
        assert.equal(
          (
            await handler.fetch(
              nativeDelivery(
                "unplanned-tick",
                new Date(Date.parse(times.first) - 60_000).toISOString(),
                { trigger },
              ),
            )
          ).status,
          204,
        );
        for (const override of [
          { BERTH_D1_QUALIFICATION_OPERATION_ID: undefined },
          { BERTH_D1_QUALIFICATION_TRIGGER_ID: undefined },
          { NEON_BRANCH_ID: "br-other-123456" },
          { DATABASE_URL: undefined },
          { DATABASE_URL_UNPOOLED: "postgresql://forbidden.invalid/neondb" },
          { BERTH_D1_QUALIFICATION_ENDPOINT: "ep-other.aws.neon.tech" },
          {
            BERTH_D1_QUALIFICATION_DATABASE_URL:
              settings.BERTH_D1_QUALIFICATION_DATABASE_URL.replace(
                "berth_d1_scheduler",
                "postgres",
              ),
          },
          {
            BERTH_D1_QUALIFICATION_DATABASE_URL:
              settings.BERTH_D1_QUALIFICATION_DATABASE_URL.replace(
                "require",
                "prefer",
              ),
          },
          { BERTH_D1_QUALIFICATION_SECOND_AT: times.first },
        ]) {
          const unbound = await load({ ...settings, ...override });
          assert.equal((await unbound.fetch(request())).status, 503);
        }
        assert.deepEqual(attempts, { hosted: 0, rejected: 0 });
      }
      const response = await handler.fetch(request());
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("retry-after"), null);
      assert.equal(await response.text(), "");
      assert.deepEqual(attempts, { hosted: 1, rejected: 0 });
      assert.deepEqual(
        fixture.mechanisms,
        mode === "scram-plus" ? ["SCRAM-SHA-256-PLUS"] : [],
      );
      assert.equal(fixture.sql.length, mode === "scram-plus" ? 1 : 0);
      if (mode !== "scram-plus") assert.equal(fixture.replies, 0);
    });
  }
});

test("the emitted qualification ZIP fingerprints valid bindings without hashing credentials", async (t) => {
  const load = await archiveHandler(t, "d1-neon-qualification");
  const { settings } = qualificationSettings(
    fixturePassword,
    "25700000-0000-4000-8000-000000000003",
    "25700000-0000-4000-8000-000000000004",
  );
  const bound = {
    ...settings,
    BERTH_D1_QUALIFICATION_TRIGGER_ID:
      "trigger-25700000-0000-4000-8000-000000000005",
    BERTH_D1_QUALIFICATION_FIRST_AT: "2026-03-01T10:01:00.000Z",
    BERTH_D1_QUALIFICATION_SECOND_AT: "2026-03-01T10:02:00.000Z",
    BERTH_D1_QUALIFICATION_CUTOFF: "2026-03-01T10:03:00.000Z",
  };
  const log = t.mock.method(console, "log", (_message: string) => {});
  const attempts = redirectQualificationSocket(t, port, port);
  const publicProbe = () =>
    stripPublicNeonHeaders(
      nativeDelivery("forged-fixture", bound.BERTH_D1_QUALIFICATION_FIRST_AT, {
        trigger: bound.BERTH_D1_QUALIFICATION_TRIGGER_ID,
      }),
    );
  for (const [override, digest] of [
    [{}, "8cc414367d20e6140e67960922b6f2627432e6b2c18bf59fc56cdd67afd6d646"],
    [
      { BERTH_D1_QUALIFICATION_CUTOFF: "2026-03-01T10:03:01.000Z" },
      "5e7450dac68d11a99d99d0d18528888acf2dce8e551f03eac506a7fe0d8b69e2",
    ],
    [
      {
        BERTH_D1_QUALIFICATION_DATABASE_URL:
          bound.BERTH_D1_QUALIFICATION_DATABASE_URL.replace(
            fixturePassword,
            "another-disposable-password",
          ),
      },
      "8cc414367d20e6140e67960922b6f2627432e6b2c18bf59fc56cdd67afd6d646",
    ],
  ] as const) {
    log.mock.resetCalls();
    const handler = await load({ ...bound, ...override });
    assert.deepEqual(
      log.mock.calls.map(({ arguments: [message] }) => JSON.parse(message)),
      [{ d1Qualification: "binding-validated", bindingSha256: digest }],
    );
    const response = await handler.fetch(publicProbe());
    assert.equal(response.status, 401);
    assert.equal(await response.text(), "");
    assert.equal(log.mock.callCount(), 1);
  }
  log.mock.resetCalls();
  const invalid = await load({
    ...bound,
    NEON_BRANCH_ID: "br-different-branch",
  });
  assert.equal((await invalid.fetch(publicProbe())).status, 503);
  assert.equal(log.mock.callCount(), 0);
  assert.deepEqual(attempts, { hosted: 0, rejected: 0 });
});

test("the emitted Neon D1 archive dispatches the approved operation through the restricted login", async (t) => {
  assert.equal(d1ScheduleFunction.slug, "berthd1schedule255");
  assert.equal(d1ScheduleFunction.runtime, "nodejs24");
  assert.deepEqual(d1ScheduleFunction.env, {});
  assert.equal(d1ScheduleTrigger.enabled, false);
  assert.equal(d1ScheduleTrigger.type, "schedule");
  assert.equal(d1ScheduleTrigger.function_path, "/scheduled");
  assert.equal(d1ScheduleTrigger.function_slug, d1ScheduleFunction.slug);
  const load = await archiveHandler(t);

  const requests: {
    method: string;
    path: string;
    authorization: string | null;
    body: string;
  }[] = [];
  const appeared = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = createServer(async (request, res) => {
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({
      method: request.method ?? "",
      path: request.url ?? "",
      authorization: request.headers.authorization ?? null,
      body,
    });
    appeared.resolve();
    await release.promise;
    const response =
      request.method === "GET" ? listing([]) : success({ name, uuid });
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(await response.text());
  });
  fixture.listen(0, "127.0.0.1");
  t.after(() => {
    fixture.close();
  });
  await once(fixture, "listening");
  const address = fixture.address();
  assert.ok(address && typeof address === "object");

  const approval = provision();
  const trigger = `trigger-${randomUUID()}`;
  assert.equal(await ledger.authorizeProvisioning(approval), true);
  const inheritedOwnerUrl = "postgresql://postgres@127.0.0.1:1/neondb";
  for (const key of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"]) {
    const saved = process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
    process.env[key] = inheritedOwnerUrl;
  }
  const settings = archiveSettings(approval.id, trigger, address.port);
  const connections = observeBundleConnections(t, address.port);
  const handler = await load(settings);
  const occurrence = await nextOccurrence();
  const invocation = "neon-native-fixture";
  const deliver = (options: Parameters<typeof nativeDelivery>[2] = {}) =>
    nativeDelivery(invocation, occurrence, {
      path: d1ScheduleTrigger.function_path,
      trigger,
      ...options,
    });
  for (const [key, rejected] of [
    ["BERTH_D1_TRIGGER_ID", undefined],
    ["BERTH_D1_TRIGGER_ID", "invalid-trigger"],
    ["BERTH_D1_OPERATION_ID", "not-a-uuid"],
    ["BERTH_D1_FIXTURE_POSTGRES_PORT", "postgresql://fixture.invalid"],
    ["BERTH_D1_FIXTURE_POSTGRES_PASSWORD", undefined],
    ["BERTH_D1_FIXTURE_HTTP_PORT", "https://fixture.invalid"],
  ] as const) {
    const misconfigured = await load({ ...settings, [key]: rejected });
    assert.equal((await misconfigured.fetch(deliver())).status, 503, key);
  }
  assert.equal((await handler.fetch(deliver({ path: "/other" }))).status, 404);
  assert.equal(
    (await handler.fetch(deliver({ trigger: `trigger-${randomUUID()}` })))
      .status,
    400,
  );
  assert.equal((await handler.fetch(deliver({ header: null }))).status, 401);
  assert.equal(
    (await handler.fetch(stripPublicNeonHeaders(deliver()))).status,
    401,
  );
  assert.deepEqual(connections, { attempted: [], rejected: [] });

  const badLogin = await load({
    ...settings,
    BERTH_D1_FIXTURE_POSTGRES_PASSWORD: "a".repeat(43),
  });
  const failure = await badLogin.fetch(deliver());
  assert.equal(failure.status, 503);
  assert.equal(await failure.text(), "");

  const unknown = await load({
    ...settings,
    BERTH_D1_OPERATION_ID: randomUUID(),
  });
  assert.equal(
    (await unknown.fetch(deliver({ operationId: approval.id }))).status,
    204,
  );
  const stale = new Date(Date.parse(approval.opensAt) - 1).toISOString();
  assert.equal(
    (await handler.fetch(nativeDelivery("stale", stale, { trigger }))).status,
    204,
  );
  assert.deepEqual(requests, []);
  assert.deepEqual(await scheduledReceipts(), []);

  const pending = handler.fetch(deliver({ operationId: randomUUID() }));
  try {
    await Promise.race([
      appeared.promise,
      pending.then((response) =>
        assert.fail(`No D1 dispatch (HTTP ${response.status})`),
      ),
    ]);
    const { rows } = await administrator.query(`
      SELECT usename, datname FROM pg_stat_activity
      WHERE application_name = 'berth-d1-schedule-fixture'
    `);
    assert.deepEqual(rows, [
      { usename: "berth_d1_scheduler", datname: "neondb" },
    ]);
  } finally {
    release.resolve();
    assert.equal((await pending).status, 204);
  }
  const restarted = await load(settings);
  assert.equal((await restarted.fetch(deliver())).status, 204);
  const path = new URL(collection).pathname;
  const inventoryRequest = {
    method: "GET",
    path: `${path}?page=1&per_page=10`,
    authorization: null,
    body: "",
  };
  assert.deepEqual(requests, [
    inventoryRequest,
    {
      method: "POST",
      path,
      authorization: null,
      body: JSON.stringify({ name }),
    },
  ]);
  assert.deepEqual(await scheduledReceipts(), [
    {
      delivery_hash: createHash("sha256").update(invocation).digest("hex"),
      operation_id: approval.id,
      scheduled_at: new Date(occurrence),
    },
  ]);
  const history = await ledger.history(approval.id);
  assert.equal(history?.outcome, "succeeded");
  assert.deepEqual(
    history.requests.map(({ kind }) => kind),
    ["inventory", "create"],
  );

  const removal = teardown(approval.id);
  assert.equal(await ledger.authorizeTeardown(removal), true);
  const scheduled = postgresD1ScheduleLedger(scheduler);
  const acknowledged = await scheduled.begin(removal.id, {
    hash: "b".repeat(64),
    scheduledAt: await nextOccurrence(),
  });
  assert.ok(acknowledged);
  assert.equal(await scheduled.reserve(acknowledged, "get"), true);
  assert.equal(await scheduled.reserve(acknowledged, "delete"), true);
  assert.equal(await scheduled.acknowledgeDelete(acknowledged), true);

  const resumed = await load({
    ...archiveSettings(removal.id, trigger, address.port),
    BERTH_D1_FIXTURE_ACCOUNT_ID: "33333333333333333333333333333333",
    BERTH_D1_FIXTURE_NAME: "foreign-fixture-d1",
  });
  const resumedAt = await nextOccurrence();
  const resumedInvocation = "neon-resume-fixture";
  const delivery = nativeDelivery(resumedInvocation, resumedAt, { trigger });
  assert.equal((await resumed.fetch(delivery)).status, 204);
  assert.deepEqual(requests.slice(2), [inventoryRequest]);
  assert.deepEqual((await scheduledReceipts()).slice(-1), [
    {
      delivery_hash: createHash("sha256")
        .update(resumedInvocation)
        .digest("hex"),
      operation_id: removal.id,
      scheduled_at: new Date(resumedAt),
    },
  ]);
  const removalHistory = await ledger.history(removal.id);
  assert.equal(removalHistory?.outcome, "succeeded");
  assert.equal(removalHistory.reason, "verified-removal");
  assert.deepEqual(
    removalHistory.requests.map(({ kind }) => kind),
    ["get", "delete", "inventory"],
  );
  assert.deepEqual(connections.rejected, []);
  assert.equal(
    connections.attempted.filter((targetPort) => targetPort === address.port)
      .length,
    requests.length,
  );
});

test("the emitted Neon D1 archive stops at a redirect from the D1 fixture", async (t) => {
  const load = await archiveHandler(t);
  const requests: string[] = [];
  const fixture = createServer((request, res) => {
    requests.push(request.url ?? "");
    res
      .writeHead(307, {
        location: "http://d1-redirect.invalid/must-not-follow",
      })
      .end();
  });
  fixture.listen(0, "127.0.0.1");
  t.after(() => {
    fixture.close();
  });
  await once(fixture, "listening");
  const address = fixture.address();
  assert.ok(address && typeof address === "object");
  const approval = provision();
  const trigger = `trigger-${randomUUID()}`;
  assert.equal(await ledger.authorizeProvisioning(approval), true);
  const connections = observeBundleConnections(t, address.port);
  const startup = {
    PGSSLNEGOTIATION: "direct",
    PGOPTIONS: "-c fixture_invalid_startup=reject",
    PGREPLICATION: "true",
  };
  const handler = await load({
    ...archiveSettings(approval.id, trigger, address.port),
    ...startup,
  });
  const delivery = nativeDelivery(
    "neon-redirect-fixture",
    await nextOccurrence(),
    {
      trigger,
    },
  );
  const result = await withEnvironment(startup, () => handler.fetch(delivery));
  assert.equal(result.status, 204);
  assert.deepEqual(connections, {
    attempted: [port, address.port],
    rejected: [],
  });
  assert.deepEqual(requests, [
    `${new URL(collection).pathname}?page=1&per_page=10`,
  ]);
  const history = await ledger.history(approval.id);
  assert.equal(history?.outcome, "failed");
  assert.deepEqual(
    history.requests.map(({ kind }) => kind),
    ["inventory"],
  );
});

/** Observe each schedule claim waiting while the fixture owns the operation lock. */
async function waitForScheduleLock(pid: number, closesAt: string, count = 1) {
  while (Date.now() < Date.parse(closesAt)) {
    const { rows } = await administrator.query<{ waiting: number }>(
      `SELECT count(*)::integer AS waiting FROM pg_stat_activity
       WHERE usename = 'berth_d1_scheduler' AND state = 'active'
         AND wait_event_type = 'Lock'
         AND clock_timestamp() < $2::timestamptz
       HAVING bool_or($1 = ANY(pg_blocking_pids(pid)))`,
      [pid, closesAt],
    );
    if (rows[0]?.waiting === count) return;
    await delay(10);
  }
  assert.fail(`Expected ${count} schedule claims waiting on the operation`);
}

/** Discard a fixture connection if its open transaction cannot be rolled back. */
async function rollbackAndRelease(client: pg.PoolClient) {
  let rolledBack = false;
  try {
    await client.query("ROLLBACK");
    rolledBack = true;
  } finally {
    client.release(!rolledBack);
  }
}

test("D1 native delivery cannot claim with an administrator connection", async () => {
  const approval = provision();
  const { provider, requests } = intercept((_url, method) =>
    method === "POST" ? success({ name, uuid }) : listing([]),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  const before = await app.history(approval.id);
  const scheduledAt = await nextOccurrence();
  const host = hostedD1Schedule(
    { operationId: approval.id, triggerId: neonTrigger },
    administrator,
    provider,
  );
  const response = await host.fetch(
    nativeDelivery("native-wrong-login", scheduledAt),
  );
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.deepEqual(requests, []);
  assert.deepEqual(await scheduledReceipts(), []);
  assert.deepEqual(await app.history(approval.id), before);
});

test("D1 native delivery rejects SET ROLE from an administrator and separate fixture logins", async () => {
  const approval = provision();
  const { provider, requests } = intercept((_url, method) =>
    method === "POST" ? success({ name, uuid }) : listing([]),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  const before = await app.history(approval.id);
  const at = await nextOccurrence();
  const binding = { operationId: approval.id, triggerId: neonTrigger };
  const deliver = (sql: Pick<pg.Pool, "query">) =>
    hostedD1Schedule(binding, sql, provider).fetch(
      nativeDelivery("native-wrong-role", at),
    );
  const switched = await administrator.connect();
  try {
    await switched.query("BEGIN; SET LOCAL ROLE berth_d1_scheduler");
    assert.deepEqual(
      (
        await switched.query(
          "SELECT current_user AS active, session_user AS login",
        )
      ).rows,
      [{ active: "berth_d1_scheduler", login: "postgres" }],
    );
    assert.equal((await deliver(switched)).status, 204);
  } finally {
    await rollbackAndRelease(switched);
  }
  for (const role of [executor, owner]) {
    const response = await deliver(role);
    assert.equal(response.status, 503);
    assert.equal(await response.text(), "");
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(await scheduledReceipts(), []);
  assert.deepEqual(await app.history(approval.id), before);
});

test("D1 native delivery closes the scheduler path after approval or owner privilege drift", async () => {
  const approval = provision();
  const { provider, requests } = intercept((_url, method) =>
    method === "POST" ? success({ name, uuid }) : listing([]),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  const before = await app.history(approval.id);
  const at = await nextOccurrence();
  const host = hostedD1Schedule(
    { operationId: approval.id, triggerId: neonTrigger },
    scheduler,
    provider,
  );
  const deliver = () =>
    host.fetch(nativeDelivery("native-privilege-drift", at));
  for (const [grant, revoke] of [
    [
      "GRANT UPDATE (request_limit, closes_at) ON berth_d1.schedule_operation TO berth_d1_scheduler",
      "REVOKE UPDATE (request_limit, closes_at) ON berth_d1.schedule_operation FROM berth_d1_scheduler",
    ],
    [
      "GRANT DELETE, TRUNCATE ON berth_d1.schedule_receipt TO berth_d1_scheduler",
      "REVOKE DELETE, TRUNCATE ON berth_d1.schedule_receipt FROM berth_d1_scheduler",
    ],
    [
      "GRANT CREATE ON SCHEMA public TO berth_d1_scheduler",
      "REVOKE CREATE ON SCHEMA public FROM berth_d1_scheduler",
    ],
    [
      "ALTER ROLE berth_d1_scheduler CREATEROLE",
      "ALTER ROLE berth_d1_scheduler NOCREATEROLE",
    ],
    [
      "GRANT pg_read_all_stats TO berth_d1_scheduler",
      "REVOKE pg_read_all_stats FROM berth_d1_scheduler",
    ],
    [
      "GRANT TRIGGER ON berth_d1.operation TO berth_d1_scheduler",
      "REVOKE TRIGGER ON berth_d1.operation FROM berth_d1_scheduler",
    ],
    [
      "GRANT berth_d1_executor TO berth_d1_scheduler",
      "REVOKE berth_d1_executor FROM berth_d1_scheduler",
    ],
    [
      "GRANT berth_d1_owner_evidence TO berth_d1_scheduler",
      "REVOKE berth_d1_owner_evidence FROM berth_d1_scheduler",
    ],
    [
      "GRANT INSERT (id) ON berth_d1.operation TO berth_d1_scheduler",
      "REVOKE INSERT (id) ON berth_d1.operation FROM berth_d1_scheduler",
    ],
    [
      "GRANT INSERT (id) ON berth_d1.schedule_operation TO berth_d1_scheduler",
      "REVOKE INSERT (id) ON berth_d1.schedule_operation FROM berth_d1_scheduler",
    ],
    [
      "GRANT EXECUTE ON FUNCTION berth_d1.record_owner_removal(jsonb) TO berth_d1_scheduler",
      "REVOKE EXECUTE ON FUNCTION berth_d1.record_owner_removal(jsonb) FROM berth_d1_scheduler",
    ],
  ] as const) {
    await administrator.query(grant);
    try {
      assert.equal((await deliver()).status, 204);
      assert.deepEqual(requests, [], grant);
      assert.deepEqual(await scheduledReceipts(), [], grant);
      assert.deepEqual(await app.history(approval.id), before, grant);
    } finally {
      await administrator.query(revoke);
    }
  }
  assert.equal((await deliver()).status, 204);
  assert.deepEqual(requests, [
    `GET ${collection}?page=1&per_page=10`,
    `POST ${collection}`,
  ]);
  assert.equal((await scheduledReceipts()).length, 1);
  assert.equal((await app.history(approval.id))?.outcome, "succeeded");
});

test("D1 native schedule scopes an attested delivery to one approved operation across concurrent hosts and restart", async () => {
  const approval = { ...provision(), requestLimit: 2 };
  const created = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  const { provider, requests } = intercept((_url, method) => {
    if (method === "GET") return listing([]);
    assert.equal(method, "POST");
    created.resolve();
    return reply.promise;
  });
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  const scheduledAt = await nextOccurrence();
  const compose = (sql: Pick<pg.Pool, "query">) =>
    hostedD1Schedule(
      { operationId: approval.id, triggerId: neonTrigger },
      sql,
      provider,
    );
  const second = new pg.Pool(schedulerConfig);
  let running: Promise<Response> | undefined;
  const id = "native-create-occurrence";
  try {
    const host = compose(scheduler);
    for (const [status, request] of [
      [401, nativeDelivery(id, scheduledAt, { header: null })],
      [400, nativeDelivery(id, scheduledAt, { header: "different-id" })],
      [400, nativeDelivery(id, scheduledAt, { trigger: "trigger-foreign" })],
      [400, nativeDelivery(id, "2026-02-30T01:02:03Z")],
      [400, nativeDelivery(id, "2026-11-30T01:02:03.123456Z")],
      [400, nativeDelivery(id, scheduledAt, { rawBody: "[}" })],
      [
        400,
        nativeDelivery(id, scheduledAt, {
          rawBody: JSON.stringify("x".repeat(4096)),
        }),
      ],
      [
        404,
        nativeDelivery(id, scheduledAt, {
          path: "/scheduled?operationId=another",
        }),
      ],
      [404, new Request("https://function.test/scheduled")],
    ] as const) {
      const response = await host.fetch(request);
      assert.equal(response.status, status);
      assert.equal(await response.text(), "");
    }
    const future = new Date(Date.now() + 15_000).toISOString();
    assert.equal((await host.fetch(nativeDelivery(id, future))).status, 204);
    const anotherOperation = hostedD1Schedule(
      {
        operationId: randomUUID(),
        triggerId: neonTrigger,
      },
      scheduler,
      provider,
    );
    assert.equal(
      (await anotherOperation.fetch(nativeDelivery(id, scheduledAt))).status,
      204,
    );
    assert.deepEqual(requests, []);
    assert.deepEqual(await scheduledReceipts(), []);
    // A failed epoch update must roll back the receipt so the same native retry can still claim.
    await administrator.query(
      "ALTER TABLE berth_d1.operation ADD CONSTRAINT fixture_dispatch_interrupted CHECK (dispatch_id IS NULL)",
    );
    try {
      const interrupted = await host.fetch(nativeDelivery(id, scheduledAt));
      assert.equal(interrupted.status, 503);
      assert.equal(await interrupted.text(), "");
      assert.deepEqual(await scheduledReceipts(), []);
      assert.deepEqual(requests, []);
      const history = await app.history(approval.id);
      assert.equal(history?.dispatchId, null);
      assert.deepEqual(history?.requests, []);
    } finally {
      await administrator.query(
        "ALTER TABLE berth_d1.operation DROP CONSTRAINT fixture_dispatch_interrupted",
      );
    }
    running = host.fetch(nativeDelivery(id, scheduledAt.replace("Z", "000Z")));
    await Promise.race([
      created.promise,
      running.then(() => assert.fail("Native trigger never sent CREATE")),
    ]);
    const retry = await compose(second).fetch(nativeDelivery(id, scheduledAt));
    assert.equal(retry.status, 204);
    assert.equal(await retry.text(), "");
  } finally {
    reply.resolve(success({ name, uuid }));
    await running;
    await second.end();
  }
  assert.equal((await running)?.status, 204);
  const restarted = new pg.Pool(schedulerConfig);
  try {
    assert.equal(
      (await compose(restarted).fetch(nativeDelivery(id, scheduledAt))).status,
      204,
    );
  } finally {
    await restarted.end();
  }
  assert.deepEqual(requests, [
    `GET ${collection}?page=1&per_page=10`,
    `POST ${collection}`,
  ]);
  assert.deepEqual(
    (await app.history(approval.id))?.requests.map(({ kind }) => kind),
    ["inventory", "create"],
  );
  assert.deepEqual(await scheduledReceipts(), [
    {
      delivery_hash: createHash("sha256").update(id).digest("hex"),
      operation_id: approval.id,
      scheduled_at: new Date(scheduledAt),
    },
  ]);
});

test("D1 native scheduling checks expiry after the database lock and leaves ineligible work uncharged", async () => {
  const approval = {
    ...provision(),
    closesAt: new Date(Date.now() + 1250).toISOString(),
  };
  const { provider, requests } = intercept(() =>
    assert.fail("Unexpected provider request"),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  const scheduledAt = await nextOccurrence();
  const host = hostedD1Schedule(
    { operationId: approval.id, triggerId: neonTrigger },
    scheduler,
    provider,
  );
  const holder = await administrator.connect();
  let pending: Promise<Response> | undefined;
  try {
    const {
      rows: [session],
    } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    assert.ok(session);
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM berth_d1.operation WHERE id = $1 FOR UPDATE",
      [approval.id],
    );
    pending = host.fetch(nativeDelivery("contended-occurrence", scheduledAt));
    await waitForScheduleLock(session.pid, approval.closesAt);
    await delay(Math.max(0, Date.parse(approval.closesAt) - Date.now()) + 20);
  } finally {
    try {
      await rollbackAndRelease(holder);
    } finally {
      await pending;
    }
  }
  assert.equal((await pending)?.status, 204);
  assert.deepEqual(requests, []);
  assert.deepEqual(await scheduledReceipts(), []);
  const history = await app.history(approval.id);
  assert.equal(history?.dispatchId, null);
  assert.deepEqual(history?.requests, []);
});

test("D1 native scheduling dispatches CREATE when contention consumes most of the approval window", async () => {
  const approval = {
    ...provision(),
    closesAt: new Date(Date.now() + 2400).toISOString(),
    requestLimit: 2,
  };
  const { provider, requests } = intercept((_url, method) =>
    method === "POST" ? success({ name, uuid }) : listing([]),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  const scheduledAt = await nextOccurrence();
  const host = hostedD1Schedule(
    { operationId: approval.id, triggerId: neonTrigger },
    scheduler,
    provider,
  );
  const holder = await administrator.connect();
  const id = "contended-in-window-occurrence";
  let pending: Promise<Response> | undefined;
  try {
    const {
      rows: [session],
    } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    assert.ok(session);
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM berth_d1.operation WHERE id = $1 FOR UPDATE",
      [approval.id],
    );
    pending = host.fetch(nativeDelivery(id, scheduledAt));
    await waitForScheduleLock(session.pid, approval.closesAt);
    await delay(Math.max(0, Date.parse(approval.closesAt) - Date.now() - 800));
    const { rowCount } = await holder.query(
      `SELECT pid FROM pg_stat_activity
       WHERE usename = 'berth_d1_scheduler' AND wait_event_type = 'Lock'
         AND $1 = ANY(pg_blocking_pids(pid))
         AND $2::timestamptz - clock_timestamp()
           BETWEEN interval '1 millisecond' AND clock_timestamp() - query_start`,
      [session.pid, approval.closesAt],
    );
    assert.equal(rowCount, 1, "The lock wait must exceed the remaining window");
  } finally {
    try {
      await rollbackAndRelease(holder);
    } finally {
      await pending;
    }
  }
  assert.equal((await pending)?.status, 204);
  assert.deepEqual(requests, [
    `GET ${collection}?page=1&per_page=10`,
    `POST ${collection}`,
  ]);
  const history = await app.history(approval.id);
  assert.equal(history?.outcome, "succeeded");
  assert.deepEqual(
    history?.requests.map(({ kind }) => kind),
    ["inventory", "create"],
  );
  assert.deepEqual(await scheduledReceipts(), [
    {
      delivery_hash: createHash("sha256").update(id).digest("hex"),
      operation_id: approval.id,
      scheduled_at: new Date(scheduledAt),
    },
  ]);
});

test("D1 leaves the receipt uncharged when the contended operation becomes ineligible", async () => {
  const approval = provision();
  const { provider, requests } = intercept(() =>
    assert.fail("Unexpected provider request"),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  const scheduledAt = await nextOccurrence();
  const host = hostedD1Schedule(
    { operationId: approval.id, triggerId: neonTrigger },
    scheduler,
    provider,
  );
  const holder = await administrator.connect();
  let pending: Promise<Response> | undefined;
  try {
    const {
      rows: [session],
    } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    assert.ok(session);
    await holder.query("BEGIN");
    await holder.query(
      "UPDATE berth_d1.operation SET outcome = 'needs-reconciliation' WHERE id = $1",
      [approval.id],
    );
    pending = host.fetch(nativeDelivery("superseded-occurrence", scheduledAt));
    await waitForScheduleLock(
      session.pid,
      new Date(Date.now() + 1500).toISOString(),
    );
    await holder.query("COMMIT");
  } finally {
    try {
      await rollbackAndRelease(holder);
    } finally {
      await pending;
    }
  }
  assert.equal((await pending)?.status, 204);
  assert.deepEqual(requests, []);
  assert.deepEqual(await scheduledReceipts(), []);
  const history = await app.history(approval.id);
  assert.equal(history?.dispatchId, null);
  assert.equal(history?.outcome, "needs-reconciliation");
  assert.deepEqual(history.requests, []);
});

test("D1 bounds schedule age independently of the approved operation window", async () => {
  const now = Date.now();
  const approval = {
    ...provision(),
    opensAt: new Date(now - 420_000).toISOString(),
    closesAt: new Date(now + 60_000).toISOString(),
  };
  const { provider, requests } = intercept(() =>
    assert.fail("Unexpected provider request"),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  // Simulate an older approval so only schedule freshness can reject the occurrence.
  await administrator.query(
    "UPDATE berth_d1.operation SET authorized_at = opens_at WHERE id = $1",
    [approval.id],
  );
  const host = hostedD1Schedule(
    { operationId: approval.id, triggerId: neonTrigger },
    scheduler,
    provider,
  );
  for (const age of [500_000, 360_000]) {
    const scheduledAt = new Date(now - age).toISOString();
    assert.equal(
      (await host.fetch(nativeDelivery(`occurrence-${age}`, scheduledAt)))
        .status,
      204,
    );
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(await scheduledReceipts(), []);
  const history = await app.history(approval.id);
  assert.equal(history?.dispatchId, null);
  assert.deepEqual(history?.requests, []);
});

test("D1 rejects a provisioning allowance scoped to a different name", async () => {
  const approval = provision();
  const { provider, requests } = intercept(() =>
    assert.fail("Unexpected provider request"),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(
    await app.approveProvisioning({
      ...approval,
      allowance: { ...approval.allowance, expectedName: "another-database" },
    }),
    false,
  );
  await app.deliver(approval.id);
  assert.equal(await app.history(approval.id), null);
  assert.deepEqual(requests, []);
});

test("D1 reserves and sends only one CREATE across overlap and restart", async () => {
  const approval = provision();
  const sent = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  const { provider, requests } = intercept((_url, method) => {
    if (method === "GET") return listing([]);
    assert.equal(method, "POST");
    sent.resolve();
    return reply.promise;
  });
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  const delivery = app.deliver(approval.id);
  await Promise.race([
    sent.promise,
    delivery.then(() => assert.fail("CREATE was never dispatched")),
  ]);
  try {
    const restarted = d1Lifecycle(postgresD1Ledger(executor), provider);
    const pending = await restarted.history(approval.id);
    assert.equal(pending?.needsAttention, true);
    assert.deepEqual(
      pending?.requests.map(({ kind }) => kind),
      ["inventory", "create"],
    );
    assert.ok(pending?.dispatchId);
    await restarted.deliver(approval.id);
  } finally {
    reply.resolve(success({ name, uuid }));
  }
  await delivery;
  await app.deliver(approval.id);
  assert.deepEqual(requests, [
    `GET ${collection}?page=1&per_page=10`,
    `POST ${collection}`,
  ]);
  const history = await app.history(approval.id);
  assert.equal(history?.outcome, "succeeded");
  assert.equal(history?.needsAttention, false);
  assert.deepEqual(history?.ownership, {
    ...target,
    source: "create-response",
  });
  assert.match(history?.settledAt ?? "", /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(await app.inventory(), [
    {
      instanceId: approval.id,
      presence: "verified",
      target,
    },
  ]);
});

test("D1 SQL preserves a recorded epoch, request count, and terminal outcome", async () => {
  const approval = provision();
  const { provider } = intercept((_url, method) =>
    method === "POST" ? success({ name, uuid }) : listing([]),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  await app.deliver(approval.id);
  const settled = await app.history(approval.id);
  assert.equal(settled?.outcome, "succeeded");
  assert.ok(settled.dispatchId);
  assert.equal(settled.requests.length, 2);
  for (const [label, change] of [
    ["clear the execution epoch", "dispatch_id = NULL"],
    ["replace the execution epoch", "dispatch_id = gen_random_uuid()"],
    [
      "decrement the charged request count",
      "request_count = request_count - 1",
    ],
    ["reopen a terminal outcome", "outcome = 'active'"],
  ] as const) {
    const client = await executor.connect();
    try {
      await client.query("BEGIN");
      await assert.rejects(
        client.query(`UPDATE berth_d1.operation SET ${change} WHERE id = $1`, [
          approval.id,
        ]),
        { code: "23514" },
        label,
      );
    } finally {
      await rollbackAndRelease(client);
    }
  }
  assert.deepEqual(await app.history(approval.id), settled);
});

test("D1 receipt privileges allow only executor insertion and the operation projection", async () => {
  assert.deepEqual(
    (await executor.query("SELECT operation_id FROM berth_d1.schedule_receipt"))
      .rows,
    [],
  );
  for (const [role, query] of [
    [executor, "SELECT delivery_hash FROM berth_d1.schedule_receipt"],
    [executor, "SELECT scheduled_at FROM berth_d1.schedule_receipt"],
    [executor, "UPDATE berth_d1.schedule_receipt SET scheduled_at = now()"],
    [executor, "DELETE FROM berth_d1.schedule_receipt"],
    [owner, "SELECT operation_id FROM berth_d1.schedule_receipt"],
    [
      owner,
      "INSERT INTO berth_d1.schedule_receipt SELECT NULL, NULL, NULL WHERE false",
    ],
  ] as const) {
    await assert.rejects(role.query(query), { code: "42501" }, query);
  }
  const { rows } = await administrator.query(`
    SELECT privilege_type FROM information_schema.table_privileges
    WHERE grantee = 'PUBLIC' AND table_schema = 'berth_d1'
      AND table_name = 'schedule_receipt'
    UNION ALL
    SELECT privilege_type FROM information_schema.column_privileges
    WHERE grantee = 'PUBLIC' AND table_schema = 'berth_d1'
      AND table_name = 'schedule_receipt'
  `);
  assert.deepEqual(rows, []);
});

test("D1 scheduler SQL grants expose only execution of a preapproved operation", async () => {
  const approval = provision();
  const { provider } = intercept((_url, method) =>
    method === "POST" ? success({ name, uuid }) : listing([]),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(approval), true);
  const host = hostedD1Schedule(
    { operationId: approval.id, triggerId: neonTrigger },
    scheduler,
    provider,
  );
  assert.equal(
    (
      await host.fetch(
        nativeDelivery("native-sql-control", await nextOccurrence()),
      )
    ).status,
    204,
  );
  const before = await app.history(approval.id);
  assert.equal(before?.outcome, "succeeded");
  const receipts = await scheduledReceipts();
  assert.deepEqual(
    (
      await scheduler.query(
        "SELECT operation_id FROM berth_d1.schedule_receipt",
      )
    ).rows,
    [{ operation_id: approval.id }],
  );
  assert.deepEqual(
    (
      await scheduler.query(
        "SELECT owner_removal_recorded FROM berth_d1.schedule_operation",
      )
    ).rows,
    [{ owner_removal_recorded: false }],
  );

  const client = await scheduler.connect();
  try {
    for (const [statement, code] of [
      [
        "INSERT INTO berth_d1.operation (id) SELECT gen_random_uuid() WHERE false",
        "42501",
      ],
      [
        "INSERT INTO berth_d1.schedule_operation (id) SELECT gen_random_uuid() WHERE false",
        "42501",
      ],
      [
        "UPDATE berth_d1.schedule_operation SET id = gen_random_uuid()",
        "42501",
      ],
      [
        "UPDATE berth_d1.schedule_operation SET provisioning_id = NULL",
        "42501",
      ],
      [
        "UPDATE berth_d1.schedule_operation SET account_id = 'ffffffffffffffffffffffffffffffff'",
        "42501",
      ],
      ["UPDATE berth_d1.schedule_operation SET name = 'foreign'", "42501"],
      ["UPDATE berth_d1.schedule_operation SET opens_at = now()", "42501"],
      ["UPDATE berth_d1.schedule_operation SET closes_at = now()", "42501"],
      ["UPDATE berth_d1.schedule_operation SET authorized_at = now()", "42501"],
      ["UPDATE berth_d1.schedule_operation SET request_limit = 3", "42501"],
      ["UPDATE berth_d1.schedule_operation SET emptiness = '{}'", "42501"],
      [
        "UPDATE berth_d1.schedule_operation SET ownership = jsonb_set(ownership, '{uuid}', to_jsonb(gen_random_uuid()))",
        "42501",
      ],
      ["DELETE FROM berth_d1.schedule_operation", "42501"],
      [
        `INSERT INTO berth_d1.schedule_receipt (delivery_hash, operation_id, scheduled_at)
         SELECT repeat('a', 64), gen_random_uuid(), now() WHERE false`,
        "42501",
      ],
      ["UPDATE berth_d1.schedule_receipt SET scheduled_at = now()", "42501"],
      ["DELETE FROM berth_d1.schedule_receipt", "42501"],
      ["SELECT delivery_hash FROM berth_d1.schedule_receipt", "42501"],
      ["SELECT scheduled_at FROM berth_d1.schedule_receipt", "42501"],
      ["UPDATE berth_d1.request SET reserved_at = now()", "42501"],
      ["DELETE FROM berth_d1.request", "42501"],
      ["SELECT * FROM berth_d1.request", "42501"],
      ["SELECT owner_evidence FROM berth_d1.operation", "42501"],
      ["UPDATE berth_d1.operation SET owner_evidence = '{}'", "42501"],
      ["SELECT berth_d1.record_owner_removal('{}'::jsonb)", "42501"],
      ["SELECT berth_d1.lock_schedule_operation(gen_random_uuid())", "42501"],
      ["SET ROLE berth_d1_executor", "42501"],
      ["SET ROLE berth_d1_owner_evidence", "42501"],
      ["CREATE SCHEMA berth_d1_other", "42501"],
      ["CREATE TABLE berth_d1.abuse (id uuid)", "42501"],
      ["CREATE ROLE berth_d1_other", "42501"],
      ["ALTER ROLE berth_d1_executor SET statement_timeout = '1s'", "42501"],
    ] as const) {
      await client.query("BEGIN");
      try {
        await assert.rejects(client.query(statement), { code }, statement);
      } finally {
        await client.query("ROLLBACK");
      }
    }
  } finally {
    client.release();
  }
  assert.deepEqual(await app.history(approval.id), before);
  assert.deepEqual(await scheduledReceipts(), receipts);
});

/** Teardown needs its own authorization and a dated fixture proof for the owned UUID. */
function teardown(instanceId: string) {
  const { id, opensAt, closesAt } = provision();
  return {
    id,
    instanceId,
    opensAt,
    closesAt,
    requestLimit: 3,
    proof: {
      source: "synthetic-fixture",
      target,
      observedAt: new Date().toISOString(),
      writeExcludedUntil: closesAt,
      empty: true,
      writeExcluded: true,
    } as const,
  };
}

test("D1 scheduler SQL cannot append unapproved or expired request evidence", async () => {
  const approval = provision();
  const authorized = postgresD1ScheduleLedger(scheduler);
  const recordRequest = () =>
    scheduler.query(
      `INSERT INTO berth_d1.request (operation_id, ordinal, kind, reserved_at)
       VALUES ($1, 3, 'create', now())`,
      [approval.id],
    );
  await assert.rejects(recordRequest(), { code: "42501" });
  assert.equal(
    await authorized.reserve(
      { id: approval.id, dispatchId: randomUUID() },
      "inventory",
    ),
    false,
  );
  assert.equal(await ledger.authorizeProvisioning(approval), true);
  const claim = await authorized.begin(approval.id, {
    hash: "b".repeat(64),
    scheduledAt: await nextOccurrence(),
  });
  assert.ok(claim);
  assert.equal(await authorized.reserve(claim, "create"), false);
  assert.equal(await authorized.reserve(claim, "inventory"), true);
  const receipts = await scheduledReceipts();
  await administrator.query(
    `UPDATE berth_d1.operation SET opens_at = now() - interval '1 minute',
      closes_at = now() - interval '1 second' WHERE id = $1`,
    [approval.id],
  );
  await assert.rejects(recordRequest(), { code: "42501" });
  assert.equal(await authorized.reserve(claim, "create"), false);
  assert.deepEqual(
    (await ledger.history(approval.id))?.requests.map(({ kind }) => kind),
    ["inventory"],
  );
  assert.deepEqual(await scheduledReceipts(), receipts);
});

test("D1 scheduler SQL cannot forge teardown settlement before reserving its requests", async () => {
  const create = { ...provision(), requestLimit: 2 };
  const { provider } = intercept((_url, method) =>
    method === "POST" ? success({ name, uuid }) : listing([]),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(create), true);
  await app.deliver(create.id);
  const remove = teardown(create.id);
  assert.equal(await app.approveTeardown(remove), true);
  const before = await app.history(remove.id);
  await assert.rejects(
    scheduler.query(
      `UPDATE berth_d1.schedule_operation
       SET outcome = 'succeeded', acknowledged_at = now(), settled_at = now() WHERE id = $1`,
      [remove.id],
    ),
    { code: "42501" },
  );
  assert.deepEqual(await app.history(remove.id), before);
  assert.deepEqual(await app.inventory(), [
    { instanceId: create.id, presence: "verified", target },
  ]);

  const scheduled = postgresD1ScheduleLedger(scheduler);
  const priorOccurrence = await nextOccurrence();
  const claim = await scheduled.begin(remove.id, {
    hash: "c".repeat(64),
    scheduledAt: priorOccurrence,
  });
  assert.ok(claim);
  const verified = {
    outcome: "succeeded",
    reason: "verified-removal",
  } as const;
  assert.equal(await scheduled.acknowledgeDelete(claim), false);
  assert.equal(await scheduled.reserve(claim, "inventory"), false);
  assert.equal(await scheduled.reserve(claim, "get"), true);
  assert.equal(await scheduled.acknowledgeDelete(claim), false);
  assert.equal(await scheduled.reserve(claim, "delete"), true);
  assert.equal(await scheduled.reserve(claim, "inventory"), false);
  await scheduled.settle(claim, verified);
  assert.equal((await app.history(remove.id))?.settledAt, null);
  assert.equal(await scheduled.acknowledgeDelete(claim), true);
  assert.equal(await scheduled.acknowledgeDelete(claim), false);
  await scheduled.settle(claim, verified);
  assert.equal((await app.history(remove.id))?.settledAt, null);

  const delivery = {
    hash: "e".repeat(64),
    scheduledAt: await nextOccurrence(),
  };
  const receipts = await scheduledReceipts();
  const acknowledged = await app.history(remove.id);
  const cutoff = remove.closesAt;
  for (const qualification of [
    { cutoff: cutoff.replace("Z", "001Z"), priorOccurrence },
    { cutoff, priorOccurrence: priorOccurrence.replace("Z", "001Z") },
  ]) {
    const qualified = postgresD1ScheduleLedger(scheduler, qualification);
    assert.equal(await qualified.begin(remove.id, delivery), null);
    assert.deepEqual(await scheduledReceipts(), receipts);
    assert.deepEqual(await app.history(remove.id), acknowledged);
  }
  const exact = postgresD1ScheduleLedger(scheduler, {
    cutoff,
    priorOccurrence,
  });
  const resumed = await exact.begin(remove.id, delivery);
  assert.equal(resumed?.action.kind, "verify-delete");
  assert.equal(resumed.dispatchId, claim.dispatchId);
  assert.deepEqual(await scheduledReceipts(), [
    ...receipts,
    {
      delivery_hash: delivery.hash,
      operation_id: remove.id,
      scheduled_at: new Date(delivery.scheduledAt),
    },
  ]);

  assert.equal(await scheduled.reserve(claim, "inventory"), true);
  assert.equal(await scheduled.reserve(claim, "inventory"), false);
  await scheduled.settle(claim, {
    ...verified,
    ownership: { ...target, source: "create-response" },
  });
  assert.equal((await app.history(remove.id))?.settledAt, null);
  assert.deepEqual(await app.inventory(), [
    { instanceId: create.id, presence: "uncertain", target },
  ]);
});

test("D1 scheduled writes recheck the effective login and grants on a later pooled call", async () => {
  const approval = provision();
  assert.equal(await ledger.authorizeProvisioning(approval), true);
  const claim = await postgresD1ScheduleLedger(scheduler).begin(approval.id, {
    hash: "d".repeat(64),
    scheduledAt: await nextOccurrence(),
  });
  assert.ok(claim);

  const switched = await administrator.connect();
  try {
    await switched.query("BEGIN; SET LOCAL ROLE berth_d1_scheduler");
    assert.equal(
      await postgresD1ScheduleLedger(switched).reserve(claim, "inventory"),
      false,
    );
  } finally {
    await rollbackAndRelease(switched);
  }

  const laterPool = new pg.Pool(schedulerConfig);
  try {
    const later = postgresD1ScheduleLedger(laterPool);
    await administrator.query(
      "GRANT UPDATE (request_limit) ON berth_d1.operation TO berth_d1_scheduler",
    );
    try {
      assert.equal(await later.reserve(claim, "inventory"), false);
      assert.deepEqual((await ledger.history(approval.id))?.requests, []);
    } finally {
      await administrator.query(
        "REVOKE UPDATE (request_limit) ON berth_d1.operation FROM berth_d1_scheduler",
      );
    }
    assert.equal(await later.reserve(claim, "inventory"), true);
  } finally {
    await laterPool.end();
  }
  assert.deepEqual(
    (await ledger.history(approval.id))?.requests.map(({ kind }) => kind),
    ["inventory"],
  );
});

test("D1 resumes only the final listing for a fresh native occurrence after a committed DELETE acknowledgment", async () => {
  const create = { ...provision(), requestLimit: 2 };
  const replacement = { name, uuid: "33333333-3333-4333-8333-333333333333" };
  const listingStarted = Promise.withResolvers<void>();
  const finalListing = Promise.withResolvers<Response>();
  let removed = false;
  const { provider, requests } = intercept((url, method) => {
    if (method === "POST") return success({ name, uuid });
    if (method === "DELETE") {
      removed = true;
      return success(null);
    }
    if (url.endsWith(uuid)) return success({ name, uuid });
    if (!removed) return listing([]);
    listingStarted.resolve();
    return finalListing.promise;
  });
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(create), true);
  const createAt = await nextOccurrence();
  const createHost = hostedD1Schedule(
    { operationId: create.id, triggerId: neonTrigger },
    scheduler,
    provider,
  );
  assert.equal(
    (
      await createHost.fetch(
        nativeDelivery("native-create-before-delete", createAt),
      )
    ).status,
    204,
  );
  const [createReceipt] = await scheduledReceipts();
  assert.equal(createReceipt?.operation_id, create.id);
  const provisioning = await app.history(create.id);
  const remove = teardown(create.id);
  assert.equal(await app.approveTeardown(remove), true);
  const scheduledAt = await nextOccurrence();
  const binding = { operationId: remove.id, triggerId: neonTrigger };
  const receipt = (id: string, at: string) => ({
    delivery_hash: createHash("sha256").update(id).digest("hex"),
    operation_id: remove.id,
    scheduled_at: new Date(at),
  });
  // Roll back the final request reservation, as on connection loss before its commit.
  await administrator.query(`
    CREATE FUNCTION berth_d1.fixture_interrupt_listing() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.ordinal = 3 THEN RAISE EXCEPTION 'fixture interruption'; END IF;
      RETURN NEW;
    END; $$;
    REVOKE ALL ON FUNCTION berth_d1.fixture_interrupt_listing() FROM PUBLIC;
    CREATE TRIGGER fixture_interrupt_listing BEFORE INSERT ON berth_d1.request
    FOR EACH ROW EXECUTE FUNCTION berth_d1.fixture_interrupt_listing()
  `);
  const id = "native-delete-occurrence";
  try {
    const original = hostedD1Schedule(binding, scheduler, provider);
    const interrupted = await original.fetch(nativeDelivery(id, scheduledAt));
    assert.equal(interrupted.status, 503);
    assert.equal(await interrupted.text(), "");
  } finally {
    await administrator.query(
      "DROP TRIGGER fixture_interrupt_listing ON berth_d1.request; DROP FUNCTION berth_d1.fixture_interrupt_listing()",
    );
  }
  const acknowledged = await app.history(remove.id);
  assert.ok(acknowledged?.hostedDeletionAcknowledgedAt);
  assert.ok(acknowledged.dispatchId);
  await assert.rejects(
    scheduler.query(
      "UPDATE berth_d1.schedule_operation SET acknowledged_at = NULL WHERE id = $1",
      [remove.id],
    ),
    { code: "42501" },
  );
  assert.equal(acknowledged.settledAt, null);
  assert.deepEqual(
    acknowledged.requests.map(({ kind }) => kind),
    ["get", "delete"],
  );
  assert.deepEqual(await scheduledReceipts(), [
    createReceipt,
    receipt(id, scheduledAt),
  ]);
  assert.deepEqual(requests, [
    `GET ${collection}?page=1&per_page=10`,
    `POST ${collection}`,
    `GET ${collection}/${uuid}`,
    `DELETE ${collection}/${uuid}`,
  ]);
  assert.deepEqual(await app.inventory(), [
    { instanceId: create.id, presence: "uncertain", target },
  ]);

  const freshId = "native-delete-next-occurrence";
  const freshAt = await nextOccurrence();
  const restarted = new pg.Pool(schedulerConfig);
  let resumed: Promise<Response>[] = [];
  try {
    const host = hostedD1Schedule(binding, restarted, provider);
    assert.equal(
      (await host.fetch(nativeDelivery(id, scheduledAt))).status,
      204,
    );
    assert.deepEqual(await app.history(remove.id), acknowledged);
    assert.equal(requests.length, 4);
    assert.deepEqual(await scheduledReceipts(), [
      createReceipt,
      receipt(id, scheduledAt),
    ]);
    const holder = await administrator.connect();
    try {
      await holder.query("BEGIN");
      const {
        rows: [session],
      } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      assert.ok(session);
      await holder.query(
        "SELECT id FROM berth_d1.operation WHERE id = $1 FOR UPDATE",
        [remove.id],
      );
      resumed = [
        host.fetch(nativeDelivery(freshId, freshAt)),
        hostedD1Schedule(binding, scheduler, provider).fetch(
          nativeDelivery(freshId, freshAt),
        ),
      ];
      await waitForScheduleLock(
        session.pid,
        new Date(Date.now() + 1500).toISOString(),
        2,
      );
    } finally {
      await rollbackAndRelease(holder);
    }
    await Promise.race([
      listingStarted.promise,
      Promise.all(resumed).then(() => assert.fail("No resumed final listing")),
    ]);
    const duplicate = await Promise.race([
      ...resumed,
      delay(1500, null, { ref: false }),
    ]);
    assert.equal(
      duplicate?.status,
      204,
      "A duplicate returns while the listing is still in flight",
    );
    assert.equal((await app.history(remove.id))?.settledAt, null);
    assert.deepEqual(await scheduledReceipts(), [
      createReceipt,
      receipt(id, scheduledAt),
      receipt(freshId, freshAt),
    ]);
  } finally {
    finalListing.resolve(listing([replacement]));
    try {
      await Promise.all(resumed);
    } finally {
      await restarted.end();
    }
  }
  for (const response of await Promise.all(resumed)) {
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
  }
  assert.deepEqual(requests, [
    `GET ${collection}?page=1&per_page=10`,
    `POST ${collection}`,
    `GET ${collection}/${uuid}`,
    `DELETE ${collection}/${uuid}`,
    `GET ${collection}?page=1&per_page=10`,
  ]);
  assert.deepEqual(await scheduledReceipts(), [
    createReceipt,
    receipt(id, scheduledAt),
    receipt(freshId, freshAt),
  ]);
  const settled = await app.history(remove.id);
  assert.ok(settled?.settledAt);
  assert.equal(settled.outcome, "succeeded");
  assert.equal(settled.reason, "verified-removal");
  assert.equal(settled.dispatchId, acknowledged.dispatchId);
  assert.equal(
    settled.hostedDeletionAcknowledgedAt,
    acknowledged.hostedDeletionAcknowledgedAt,
  );
  assert.deepEqual(settled.requests.slice(0, 2), acknowledged.requests);
  assert.equal(settled.requests[2]?.kind, "inventory");
  assert.deepEqual(await app.history(create.id), provisioning);
  assert.deepEqual(await app.inventory(), []);
});

test("D1 authorizes and verifies teardown separately after provisioning spends its own budget", async () => {
  const create = { ...provision(), requestLimit: 2 };
  let removed = false;
  const { provider, requests } = intercept((url, method) => {
    if (method === "POST") return success({ name, uuid });
    if (method === "DELETE") {
      assert.equal(url, `${collection}/${uuid}`);
      removed = true;
      return success(null);
    }
    if (url.endsWith(uuid)) return success({ name, uuid });
    return listing(
      removed ? [{ name, uuid: "33333333-3333-4333-8333-333333333333" }] : [],
    );
  });
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(create), true);
  assert.equal(await app.approveTeardown(teardown(create.id)), false);
  await app.deliver(create.id);
  const remove = teardown(create.id);
  assert.equal(await app.approveTeardown({ ...remove, id: create.id }), false);
  assert.equal(
    await app.approveTeardown({
      ...remove,
      proof: {
        ...remove.proof,
        target: { ...target, uuid: "33333333-3333-4333-8333-333333333333" },
      },
    }),
    false,
  );
  assert.equal(await app.approveTeardown(remove), true);
  assert.equal(
    await app.approveTeardown({ ...remove, id: randomUUID() }),
    false,
  );
  await Promise.all([app.deliver(remove.id), app.deliver(remove.id)]);
  assert.deepEqual(requests, [
    `GET ${collection}?page=1&per_page=10`,
    `POST ${collection}`,
    `GET ${collection}/${uuid}`,
    `DELETE ${collection}/${uuid}`,
    `GET ${collection}?page=1&per_page=10`,
  ]);
  const history = await app.history(remove.id);
  assert.equal(history?.instanceId, create.id);
  assert.equal(history?.outcome, "succeeded");
  assert.equal(history?.reason, "verified-removal");
  assert.equal(history?.requestLimit, 3);
  assert.deepEqual(
    history?.requests.map(({ kind }) => kind),
    ["get", "delete", "inventory"],
  );
  assert.equal((await app.history(create.id))?.requests.length, 2);
  assert.deepEqual(await app.inventory(), []);
});

test("D1 resumes the single final listing after a durable DELETE acknowledgment", async () => {
  const create = provision();
  const acknowledged = Promise.withResolvers<void>();
  const continueOriginal = Promise.withResolvers<void>();
  const listingStarted = Promise.withResolvers<void>();
  const listingReply = Promise.withResolvers<Response>();
  let removed = false;
  const { provider, requests } = intercept((url, method) => {
    if (method === "POST") return success({ name, uuid });
    if (method === "DELETE") {
      removed = true;
      return success(null);
    }
    if (url.endsWith(uuid)) return success({ name, uuid });
    if (!removed) return listing([]);
    listingStarted.resolve();
    return listingReply.promise;
  });
  const original = d1Lifecycle(
    {
      ...ledger,
      async acknowledgeDelete(claim) {
        const saved = await ledger.acknowledgeDelete(claim);
        if (saved) {
          acknowledged.resolve();
          await continueOriginal.promise;
        }
        return saved;
      },
    },
    provider,
  );
  assert.equal(await original.approveProvisioning(create), true);
  await original.deliver(create.id);
  const remove = teardown(create.id);
  assert.equal(await original.approveTeardown(remove), true);
  const interrupted = original.deliver(remove.id);
  const restarted = d1Lifecycle(postgresD1Ledger(executor), provider);
  let resumed: Promise<void> | undefined;
  try {
    await Promise.race([
      acknowledged.promise,
      interrupted.then(() =>
        assert.fail("DELETE acknowledgment was never saved"),
      ),
    ]);
    const acknowledgedHistory = await restarted.history(remove.id);
    assert.ok(acknowledgedHistory?.hostedDeletionAcknowledgedAt);
    assert.deepEqual(
      acknowledgedHistory.requests.map(({ kind }) => kind),
      ["get", "delete"],
    );
    resumed = restarted.deliver(remove.id);
    await Promise.race([
      listingStarted.promise,
      resumed.then(() =>
        assert.fail("Restart did not dispatch the final listing"),
      ),
    ]);
    continueOriginal.resolve();
    await Promise.all([interrupted, restarted.deliver(remove.id)]);
    assert.equal((await restarted.history(remove.id))?.settledAt, null);
    assert.equal((await restarted.inventory())[0]?.presence, "uncertain");
    listingReply.resolve(listing([]));
    await resumed;
    const verified = await restarted.history(remove.id);
    assert.equal(verified?.dispatchId, acknowledgedHistory.dispatchId);
    assert.equal(
      verified?.hostedDeletionAcknowledgedAt,
      acknowledgedHistory.hostedDeletionAcknowledgedAt,
    );
    assert.equal(verified?.outcome, "succeeded");
    assert.deepEqual(
      verified.requests.map(({ kind }) => kind),
      ["get", "delete", "inventory"],
    );
    assert.deepEqual(requests, [
      `GET ${collection}?page=1&per_page=10`,
      `POST ${collection}`,
      `GET ${collection}/${uuid}`,
      `DELETE ${collection}/${uuid}`,
      `GET ${collection}?page=1&per_page=10`,
    ]);
    assert.deepEqual(await restarted.inventory(), []);
  } finally {
    continueOriginal.resolve();
    listingReply.resolve(listing([]));
    await Promise.all([interrupted, resumed]);
  }
});

test("D1 keeps a lost CREATE unresolved until independent fixture evidence identifies its exact dispatch and UUID", async () => {
  const approval = {
    ...provision(),
    closesAt: new Date(Date.now() + 750).toISOString(),
  };
  let support: unknown;
  let accepted = false;
  let mutationSignal: AbortSignal | undefined;
  const { provider, requests } = intercept(async (url, method, signal) => {
    if (method === "POST") {
      accepted = true;
      mutationSignal = signal;
      await delay(5000, undefined, { signal });
      return success({ name, uuid });
    }
    if (url.endsWith(uuid) && accepted) return success({ name, uuid });
    return listing(accepted ? [{ name, uuid }] : []);
  });
  const correlation = { read: async () => support };
  const app = d1Lifecycle(ledger, provider, correlation);
  assert.equal(await app.approveProvisioning(approval), true);
  await app.deliver(approval.id);
  assert.equal(accepted, true);
  assert.equal(mutationSignal?.aborted, true);
  assert.equal(mutationSignal?.reason.name, "TimeoutError");
  const unresolved = await app.history(approval.id);
  assert.ok(unresolved?.dispatchId);
  assert.equal(unresolved.outcome, "needs-reconciliation");
  assert.deepEqual(await app.inventory(), [
    {
      instanceId: approval.id,
      presence: "uncertain",
      target: { accountId, name, uuid: null },
    },
  ]);
  const restarted = d1Lifecycle(
    postgresD1Ledger(executor),
    provider,
    correlation,
  );
  await restarted.deliver(approval.id);
  assert.equal(await restarted.reconcileCreation(approval.id), false);

  const correlated = {
    source: "synthetic-correlated-create",
    operationId: approval.id,
    dispatchId: unresolved.dispatchId,
    evidenceId: randomUUID(),
    observedAt: new Date().toISOString(),
    target,
  } as const;
  for (const candidate of [
    { ...correlated, dispatchId: randomUUID() },
    { ...correlated, target: { ...target, uuid: "invalid-fixture-id" } },
    { ...correlated, source: "same-name-inventory" },
    { ...correlated, target: null },
    { ...correlated, observedAt: approval.opensAt },
  ]) {
    support = candidate;
    assert.equal(await restarted.reconcileCreation(approval.id), false);
  }
  assert.equal(requests.length, 2);
  support = correlated;
  assert.equal(await restarted.reconcileCreation(approval.id), true);
  assert.equal(await restarted.reconcileCreation(approval.id), false);
  assert.deepEqual(requests, [
    `GET ${collection}?page=1&per_page=10`,
    `POST ${collection}`,
    `GET ${collection}/${uuid}`,
  ]);
  const reconciled = await app.history(approval.id);
  assert.equal(reconciled?.outcome, "succeeded");
  assert.deepEqual(reconciled?.ownership, {
    ...target,
    source: "synthetic-correlated-create",
  });
  assert.deepEqual(reconciled?.createEvidence, correlated);
  assert.deepEqual(
    reconciled?.requests.map(({ kind }) => kind),
    ["inventory", "create", "reconcile-get"],
  );
});

/** Exercise the authorized independent fixture identity and capture its dated evidence. */
async function independentCleanup(
  ownership: D1OwnedReceipt,
  instanceId: string,
  teardownId: string,
) {
  const independent = intercept((url, method) => {
    if (method === "DELETE") {
      assert.equal(url, `${collection}/${uuid}`);
      return success(null);
    }
    if (url.endsWith(uuid)) return success({ name, uuid });
    return listing([{ name, uuid: "33333333-3333-4333-8333-333333333333" }]);
  }, "d1-independent-owner-fixture");
  const signal = new AbortController().signal;
  const { instanceId: _instanceId, ...ownerApproval } = teardown(instanceId);
  assert.deepEqual(
    await independent.provider.remove(ownership, ownerApproval.proof, signal),
    { kind: "delete-acknowledged" },
  );
  const ackAt = new Date().toISOString();
  await delay(2);
  const reading = await independent.provider.inventory(signal);
  assert.equal(reading.kind, "complete");
  const evidence: D1OwnerRemovalEvidence = {
    source: "synthetic-owner-cleanup",
    teardownId,
    instanceId,
    ownerApproval,
    acknowledgment: {
      kind: "owner-delete-acknowledged",
      id: randomUUID(),
      observedAt: ackAt,
      target,
    },
    listing: {
      ...reading,
      scope: "unfiltered-account",
      authenticated: true,
      observedAt: new Date().toISOString(),
    },
  };
  assert.deepEqual(independent.requests, [
    `GET ${collection}/${uuid}`,
    `DELETE ${collection}/${uuid}`,
    `GET ${collection}?page=1&per_page=10`,
  ]);
  return evidence;
}

test("D1 admits dated independent cleanup through an evidence-only role and preserves hosted accounting", async () => {
  const create = provision();
  const runtimeGet = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  const hosted = intercept((url, method) => {
    if (method === "POST") return success({ name, uuid });
    if (url.endsWith(uuid)) {
      runtimeGet.resolve();
      return late.promise;
    }
    assert.equal(method, "GET");
    return listing([]);
  });
  const app = d1Lifecycle(ledger, hosted.provider);
  assert.equal(await app.approveProvisioning(create), true);
  await app.deliver(create.id);
  const remove = teardown(create.id);
  assert.equal(await app.approveTeardown(remove), true);
  const host = hostedD1Schedule(
    { operationId: remove.id, triggerId: neonTrigger },
    scheduler,
    hosted.provider,
  );
  const pending = host.fetch(
    nativeDelivery("native-owner-cleanup", await nextOccurrence()),
  );
  await Promise.race([
    runtimeGet.promise,
    pending.then(() => assert.fail("Hosted GET was never dispatched")),
  ]);

  try {
    const before = await app.history(remove.id);
    assert.equal(before?.outcome, "needs-reconciliation");
    assert.deepEqual(
      before.requests.map(({ kind }) => kind),
      ["get"],
    );
    assert.deepEqual(await app.inventory(), [
      { instanceId: create.id, presence: "uncertain", target },
    ]);

    const ownership = (await app.history(create.id))?.ownership;
    assert.ok(ownership);
    const evidence = await independentCleanup(ownership, create.id, remove.id);
    const { ownerApproval } = evidence;

    const intake = postgresD1OwnerEvidence(owner);
    assert.equal(
      await intake.recordRemoval(evidence.acknowledgment),
      "rejected",
    );
    assert.equal(
      await intake.recordRemoval({
        ...evidence,
        acknowledgment: { ...evidence.acknowledgment, kind: "absent" },
      }),
      "rejected",
    );
    for (const bad of [
      { ...evidence, instanceId: randomUUID() },
      { ...evidence, teardownId: randomUUID() },
      { ...evidence, ownerApproval: { ...ownerApproval, id: remove.id } },
      { ...evidence, ownerApproval: { ...ownerApproval, requestLimit: 2 } },
      {
        ...evidence,
        ownerApproval: {
          ...ownerApproval,
          proof: { ...ownerApproval.proof, writeExcluded: false },
        },
      },
      { ...evidence, acknowledgment: { ...evidence.acknowledgment, id: null } },
      {
        ...evidence,
        acknowledgment: {
          ...evidence.acknowledgment,
          target: { ...target, uuid: randomUUID() },
        },
      },
      {
        ...evidence,
        listing: {
          ...evidence.listing,
          accountId: "33333333333333333333333333333333",
        },
      },
      { ...evidence, listing: { ...evidence.listing, authenticated: false } },
      { ...evidence, listing: { ...evidence.listing, kind: "unknown" } },
      {
        ...evidence,
        listing: {
          ...evidence.listing,
          observedAt: evidence.acknowledgment.observedAt,
        },
      },
      { ...evidence, listing: { ...evidence.listing, databases: [target] } },
    ])
      assert.equal(await intake.recordRemoval(bad), "rejected");
    const listed = evidence.listing.databases[0];
    assert.ok(listed);
    for (const invalid of [
      { ...listed, extra: true },
      { ...listed, uuid: false },
      { ...listed, name: 42 },
      { ...listed, name: null },
      { ...listed, name: " leading-space" },
      { ...listed, name: "trailing-space\u00a0" },
      { ...listed, name: "control\tcharacter" },
      { ...listed, name: "𐐀".repeat(65) },
      42,
    ]) {
      assert.equal(
        await intake.recordRemoval({
          ...evidence,
          listing: { ...evidence.listing, databases: [invalid] },
        }),
        "rejected",
      );
    }
    // Send an exact numeric account ID without JSON number rounding in JavaScript.
    const numericAccount = await owner.query<{ result: string }>(
      `SELECT berth_d1.record_owner_removal(
         jsonb_set($1::jsonb, '{listing,databases,0,accountId}', to_jsonb($2::numeric))
       ) AS result`,
      [JSON.stringify(evidence), accountId],
    );
    assert.equal(numericAccount.rows[0]?.result, "rejected");
    assert.equal((await app.inventory()).length, 1);
    assert.equal(await intake.recordRemoval(evidence), "recorded");
    assert.equal(await intake.recordRemoval(evidence), "already-recorded");
    assert.equal(
      await intake.recordRemoval({
        ...evidence,
        acknowledgment: { ...evidence.acknowledgment, id: randomUUID() },
      }),
      "rejected",
    );
    await assert.rejects(owner.query("SELECT id FROM berth_d1.operation"), {
      code: "42501",
    });
    await assert.rejects(postgresD1Ledger(owner).begin(remove.id), {
      code: "42501",
    });
    await assert.rejects(
      owner.query("UPDATE berth_d1.operation SET owner_evidence = '{}'"),
      { code: "42501" },
    );
    await assert.rejects(
      owner.query(
        "INSERT INTO berth_d1.request VALUES ($1, 2, 'delete', now())",
        [remove.id],
      ),
      { code: "42501" },
    );
    await assert.rejects(
      postgresD1OwnerEvidence(executor).recordRemoval(evidence),
      { code: "42501" },
    );
    assert.deepEqual(
      (
        await scheduler.query(
          "SELECT owner_removal_recorded FROM berth_d1.schedule_operation WHERE id = $1",
          [remove.id],
        )
      ).rows,
      [{ owner_removal_recorded: true }],
    );
    assert.deepEqual(await app.inventory(), []);
    assert.deepEqual(await app.history(remove.id), {
      ...before,
      ownerRemoval: evidence,
      needsAttention: false,
    });
  } finally {
    late.resolve(success({ name, uuid }));
    await pending;
  }

  assert.equal((await pending).status, 204);
  await app.deliver(remove.id);
  const history = await app.history(remove.id);
  assert.equal(history?.outcome, "needs-reconciliation");
  assert.deepEqual(
    history.requests.map(({ kind }) => kind),
    ["get"],
  );
  assert.deepEqual(
    hosted.requests.map((request) => request.split(" ")[0]),
    ["GET", "POST", "GET"],
  );
  assert.deepEqual(await app.inventory(), []);
});

test("D1 retains uncertainty when a CREATE never reaches the provider and the account stays empty", async () => {
  const approval = {
    ...provision(),
    closesAt: new Date(Date.now() + 750).toISOString(),
  };
  let accepted = false;
  let mutationSignal: AbortSignal | undefined;
  const { provider, requests } = intercept(async (_url, method, signal) => {
    if (method === "POST") {
      mutationSignal = signal;
      await delay(5000, undefined, { signal });
      accepted = true;
      return success({ name, uuid });
    }
    return listing(accepted ? [{ name, uuid }] : []);
  });
  const app = d1Lifecycle(ledger, provider, { read: async () => undefined });
  assert.equal(await app.approveProvisioning(approval), true);
  await app.deliver(approval.id);
  assert.equal(accepted, false);
  assert.equal(mutationSignal?.aborted, true);
  assert.equal(mutationSignal?.reason.name, "TimeoutError");
  const restarted = d1Lifecycle(postgresD1Ledger(executor), provider, {
    read: async () => listing([]),
  });
  await restarted.deliver(approval.id);
  assert.equal(await restarted.reconcileCreation(approval.id), false);
  const history = await restarted.history(approval.id);
  assert.equal(history?.outcome, "needs-reconciliation");
  assert.equal(history?.ownership, null);
  assert.equal(history?.requests.length, 2);
  assert.equal(
    requests.filter((request) => request.startsWith("POST ")).length,
    1,
  );
  assert.equal((await restarted.inventory())[0]?.target.uuid, null);
});

test("D1 rejects a CREATE settlement that waits on the ledger past approval expiry", async () => {
  const approval = {
    ...provision(),
    closesAt: new Date(Date.now() + 1500).toISOString(),
  };
  const callback = Promise.withResolvers<void>();
  const { provider, requests } = intercept(async (_url, method) => {
    if (method === "GET") return listing([]);
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM berth_d1.operation WHERE id = $1 FOR UPDATE",
      [approval.id],
    );
    callback.resolve();
    return success({ name, uuid });
  });
  const app = d1Lifecycle(ledger, provider);
  const holder = await administrator.connect();
  let delivery: Promise<void> | undefined;
  try {
    const {
      rows: [holdingSession],
    } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    assert.ok(holdingSession);
    assert.equal(await app.approveProvisioning(approval), true);
    delivery = app.deliver(approval.id);
    await Promise.race([
      callback.promise,
      delivery.then(() => assert.fail("CREATE did not deliver a response")),
    ]);
    const expiresAt = Date.parse(approval.closesAt);
    let observedWait = false;
    while (!observedWait && Date.now() < expiresAt) {
      const { rowCount } = await administrator.query(
        `SELECT pid FROM pg_stat_activity
         WHERE usename = 'berth_d1_executor' AND state = 'active'
           AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))
           AND query LIKE '%SET outcome = $3, reason = $4%'
           AND clock_timestamp() < $2::timestamptz`,
        [holdingSession.pid, approval.closesAt],
      );
      observedWait = rowCount === 1;
      if (!observedWait) await delay(10);
    }
    assert.equal(
      observedWait,
      true,
      "Settlement must be blocked before expiry",
    );
    await delay(Math.max(0, expiresAt - Date.now()) + 20);
  } finally {
    try {
      await rollbackAndRelease(holder);
    } finally {
      await delivery;
    }
  }
  await app.deliver(approval.id);
  const history = await app.history(approval.id);
  assert.equal(history?.settledAt, null);
  assert.equal(history?.outcome, "needs-reconciliation");
  assert.equal(history?.ownership, null);
  assert.deepEqual(
    history?.requests.map(({ kind }) => kind),
    ["inventory", "create"],
  );
  assert.equal(requests.length, 2);
});

test("D1 accepts independent cleanup after the hosted teardown window expires", async () => {
  const create = provision();
  const { provider, requests } = intercept((_url, method) =>
    method === "POST" ? success({ name, uuid }) : listing([]),
  );
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(create), true);
  await app.deliver(create.id);
  const approved = {
    ...teardown(create.id),
    closesAt: new Date(Date.now() + 200).toISOString(),
  };
  assert.equal(await app.approveTeardown(approved), true);
  await delay(Math.max(0, Date.parse(approved.closesAt) - Date.now()) + 20);
  const before = await app.history(approved.id);
  assert.equal(before?.outcome, "needs-reconciliation");
  assert.ok(before.ownership);
  const evidence = await independentCleanup(
    before.ownership,
    create.id,
    approved.id,
  );
  assert.ok(evidence.acknowledgment.observedAt > approved.closesAt);
  assert.equal(
    await postgresD1OwnerEvidence(owner).recordRemoval(evidence),
    "recorded",
  );
  await app.deliver(approved.id);
  assert.equal(requests.length, 2);
  assert.deepEqual(await app.history(approved.id), {
    ...before,
    ownerRemoval: evidence,
    needsAttention: false,
  });
  assert.deepEqual(await app.inventory(), []);
});

test("D1 verifies expired acknowledged teardown through one independent owner listing", async () => {
  const create = provision();
  const saved = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { provider, requests } = intercept((url, method) => {
    if (method === "POST") return success({ name, uuid });
    if (method === "DELETE") return success(null);
    if (url.endsWith(uuid)) return success({ name, uuid });
    return listing([]);
  });
  const app = d1Lifecycle(
    {
      ...ledger,
      async acknowledgeDelete(claim) {
        const recorded = await ledger.acknowledgeDelete(claim);
        if (recorded) {
          saved.resolve();
          await resume.promise;
        }
        return recorded;
      },
    },
    provider,
  );
  assert.equal(await app.approveProvisioning(create), true);
  await app.deliver(create.id);
  const remove = {
    ...teardown(create.id),
    closesAt: new Date(Date.now() + 600).toISOString(),
  };
  assert.equal(await app.approveTeardown(remove), true);
  const pending = app.deliver(remove.id);
  try {
    await Promise.race([
      saved.promise,
      pending.then(() => assert.fail("DELETE acknowledgment was never saved")),
    ]);
    await delay(Math.max(0, Date.parse(remove.closesAt) - Date.now()) + 20);
  } finally {
    resume.resolve();
    await pending;
  }
  const restarted = d1Lifecycle(postgresD1Ledger(executor), provider);
  await restarted.deliver(remove.id);
  const before = await restarted.history(remove.id);
  assert.ok(before?.dispatchId);
  assert.ok(before.hostedDeletionAcknowledgedAt);
  assert.equal(before.outcome, "needs-reconciliation");
  assert.equal(before.settledAt, null);
  assert.deepEqual(
    before.requests.map(({ kind }) => kind),
    ["get", "delete"],
  );
  assert.equal((await restarted.inventory())[0]?.presence, "uncertain");
  assert.deepEqual(requests, [
    `GET ${collection}?page=1&per_page=10`,
    `POST ${collection}`,
    `GET ${collection}/${uuid}`,
    `DELETE ${collection}/${uuid}`,
  ]);

  const independent = intercept(
    () => listing([]),
    "d1-independent-owner-fixture",
  );
  const { id, opensAt, closesAt } = provision();
  const reading = await independent.provider.inventory(
    AbortSignal.timeout(1000),
  );
  assert.equal(reading.kind, "complete");
  const evidence = {
    source: "synthetic-owner-cleanup",
    instanceId: create.id,
    teardownId: remove.id,
    ownerApproval: { id, opensAt, closesAt, requestLimit: 1 },
    acknowledgment: {
      kind: "retained-hosted-ack",
      dispatchId: before.dispatchId,
      observedAt: before.hostedDeletionAcknowledgedAt,
      target,
    },
    listing: {
      ...reading,
      scope: "unfiltered-account",
      authenticated: true,
      observedAt: new Date().toISOString(),
    },
  } satisfies D1OwnerRemovalEvidence;
  assert.deepEqual(independent.requests, [
    `GET ${collection}?page=1&per_page=10`,
  ]);
  const intake = postgresD1OwnerEvidence(owner);
  for (const acknowledgment of [
    { ...evidence.acknowledgment, dispatchId: randomUUID() },
    { ...evidence.acknowledgment, observedAt: remove.opensAt },
    { ...evidence.acknowledgment, target: { ...target, uuid: randomUUID() } },
  ]) {
    assert.equal(
      await intake.recordRemoval({ ...evidence, acknowledgment }),
      "rejected",
    );
  }
  assert.equal(
    await intake.recordRemoval({
      ...evidence,
      listing: { ...evidence.listing, observedAt: remove.closesAt },
    }),
    "rejected",
  );
  assert.deepEqual(await restarted.history(remove.id), before);
  assert.equal(await intake.recordRemoval(evidence), "recorded");
  assert.equal(await intake.recordRemoval(evidence), "already-recorded");
  assert.equal(
    await intake.recordRemoval({
      ...evidence,
      ownerApproval: { ...evidence.ownerApproval, id: randomUUID() },
    }),
    "rejected",
  );
  assert.deepEqual(await restarted.history(remove.id), {
    ...before,
    ownerRemoval: evidence,
    needsAttention: false,
  });
  assert.deepEqual(await restarted.inventory(), []);
});

test("D1 keeps Inventory after an acknowledged DELETE if a later listing is incomplete", async () => {
  const create = provision();
  let removed = false;
  const { provider, requests } = intercept((url, method) => {
    if (method === "POST") return success({ name, uuid });
    if (method === "DELETE") {
      removed = true;
      return success(null);
    }
    if (url.endsWith(uuid)) return success({ name, uuid });
    return removed ? listing([], 1) : listing([]);
  });
  const app = d1Lifecycle(ledger, provider);
  assert.equal(await app.approveProvisioning(create), true);
  await app.deliver(create.id);
  const remove = teardown(create.id);
  assert.equal(await app.approveTeardown(remove), true);
  await app.deliver(remove.id);
  const restarted = d1Lifecycle(postgresD1Ledger(executor), provider);
  await restarted.deliver(remove.id);
  assert.equal(
    requests.filter((request) => request.startsWith("DELETE ")).length,
    1,
  );
  const history = await restarted.history(remove.id);
  assert.equal(history?.outcome, "needs-reconciliation");
  assert.equal(history?.reason, "removal-unverified");
  assert.ok(history.hostedDeletionAcknowledgedAt);
  assert.ok(history.settledAt);
  assert.ok(history.hostedDeletionAcknowledgedAt <= history.settledAt);
  assert.deepEqual(
    history.requests.map(({ kind }) => kind),
    ["get", "delete", "inventory"],
  );
  assert.deepEqual(await restarted.inventory(), [
    { instanceId: create.id, presence: "uncertain", target },
  ]);
});
