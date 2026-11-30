import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import pg from "pg";
import { d1QualificationFunction, d1QualificationTrigger } from "../../neon.ts";
import {
  archiveHandler,
  nativeDelivery,
  qualificationSettings,
  redirectQualificationSocket,
} from "../fixtures/d1-schedule.ts";

const port = Number(process.env.BERTH_TEST_POSTGRES_PORT);
const caFile = process.env.BERTH_TEST_POSTGRES_CA_FILE;
assert.ok(
  Number.isInteger(port) && port > 0 && port <= 65535,
  "A disposable TLS Postgres loopback port is required",
);
assert.ok(caFile, "A disposable Postgres fixture CA file is required");
const password = randomBytes(32).toString("base64url");
const administrator = new pg.Pool({
  host: "127.0.0.1",
  port,
  database: "neondb",
  user: "postgres",
  password: "berth-test-only",
  ssl: false,
  connectionTimeoutMillis: 1500,
  statement_timeout: 1500,
});
const target = {
  accountId: "25700000000000000000000000000001",
  name: "berth-synthetic-d1-257",
  uuid: "25700000-0000-4000-8000-000000000002",
};
const instanceId = "25700000-0000-4000-8000-000000000001";
const id = randomUUID();
const epoch = randomUUID();
let installed = false;
let schedulerInstalled = false;

before(async () => {
  for (const [file, installedRole] of [
    ["d1-lifecycle.sql", "lifecycle"],
    ["d1-scheduler.sql", "scheduler"],
  ]) {
    await administrator.query(
      await readFile(new URL(`../../../sql/${file}`, import.meta.url), "utf8"),
    );
    if (installedRole === "lifecycle") installed = true;
    else schedulerInstalled = true;
  }
  await administrator.query(
    `ALTER ROLE berth_d1_scheduler LOGIN PASSWORD ${pg.escapeLiteral(password)}`,
  );
});

after(async () => {
  try {
    if (installed)
      await administrator.query(
        "DROP SCHEMA berth_d1 CASCADE; DROP ROLE berth_d1_executor, berth_d1_owner_evidence",
      );
    if (schedulerInstalled)
      await administrator.query("DROP ROLE berth_d1_scheduler");
  } finally {
    await administrator.end();
  }
});

/** Create a synthetic historical approval with its GET and acknowledged DELETE already recorded. */
async function seed(times: ReturnType<typeof qualificationSettings>["times"]) {
  const first = Date.parse(times.first);
  const earlier = new Date(first - 60_000).toISOString();
  const opens = new Date(first - 30_000).toISOString();
  const acknowledged = new Date(first - 1000).toISOString();
  await administrator.query(
    `INSERT INTO berth_d1.operation
    (id, account_id, name, opens_at, closes_at, authorized_at, request_limit,
      outcome, settled_at, ownership)
    VALUES ($1, $2, $3, $4, $5, $4, 3, 'succeeded', $5, $6)`,
    [
      instanceId,
      target.accountId,
      target.name,
      earlier,
      opens,
      { ...target, source: "synthetic-correlated-create" },
    ],
  );
  await administrator.query(
    `INSERT INTO berth_d1.operation
    (id, provisioning_id, account_id, name, opens_at, closes_at, authorized_at,
      request_limit, request_count, dispatch_id, emptiness, acknowledged_at)
    VALUES ($1, $2, $3, $4, $5, $6, $5, 3, 2, $7, $8, $9)`,
    [
      id,
      instanceId,
      target.accountId,
      target.name,
      opens,
      times.cutoff,
      epoch,
      {
        source: "synthetic-fixture",
        target,
        observedAt: opens,
        writeExcludedUntil: times.cutoff,
        empty: true,
        writeExcluded: true,
      },
      acknowledged,
    ],
  );
  await administrator.query(
    `INSERT INTO berth_d1.request (operation_id, ordinal, kind, reserved_at)
    VALUES ($1, 1, 'get', $2), ($1, 2, 'delete', $2)`,
    [id, acknowledged],
  );
}

/** Capture committed state using an independent owner connection. */
async function evidence() {
  const receipts = (
    await administrator.query(`SELECT delivery_hash, operation_id, scheduled_at
    FROM berth_d1.schedule_receipt ORDER BY scheduled_at`)
  ).rows;
  const requests = (
    await administrator.query(
      `SELECT ordinal, kind FROM berth_d1.request
    WHERE operation_id = $1 ORDER BY ordinal`,
      [id],
    )
  ).rows;
  const {
    rows: [operation],
  } = await administrator.query(
    `SELECT dispatch_id, request_count, outcome, reason, acknowledged_at
    FROM berth_d1.operation WHERE id = $1`,
    [id],
  );
  return { receipts, requests, operation };
}

test("the exact D1 qualification ZIP durably rejects A replay and performs only B's synthetic inventory", async (t) => {
  assert.equal(d1QualificationFunction.slug, "berthd1qualify257");
  assert.equal(d1QualificationFunction.runtime, "nodejs24");
  assert.deepEqual(d1QualificationFunction.env, {
    DATABASE_URL: "berth-d1-disabled",
    DATABASE_URL_UNPOOLED: "berth-d1-disabled",
  });
  assert.deepEqual(d1QualificationTrigger, {
    type: "schedule",
    name: "berth-d1-neon-qualification",
    function_slug: d1QualificationFunction.slug,
    function_path: "/scheduled",
    enabled: false,
    schedule: { cron: "* * * * *" },
  });
  const load = await archiveHandler(t, "d1-neon-qualification");
  const { settings, times, trigger } = qualificationSettings(
    password,
    id,
    epoch,
  );
  await seed(times);
  const initial = await evidence();
  assert.deepEqual(initial.receipts, []);
  assert.deepEqual(initial.requests, [
    { ordinal: 1, kind: "get" },
    { ordinal: 2, kind: "delete" },
  ]);
  assert.equal(initial.operation?.dispatch_id, epoch);
  assert.equal(initial.operation?.outcome, "active");

  const authorities = getCACertificates("default");
  setDefaultCACertificates([await readFile(caFile, "utf8")]);
  t.after(() => setDefaultCACertificates(authorities));
  const attempts = redirectQualificationSocket(t, port, port);
  const deliver = (invocationId: string, scheduledAt: string) =>
    nativeDelivery(invocationId, scheduledAt, { trigger });
  const occurrenceA = () => deliver("qualification-a", times.first);
  const occurrenceB = () => deliver("qualification-b", times.second);
  const log = t.mock.method(console, "log", (_message: string) => {});
  const handler = await load(settings);
  const earlyB = await handler.fetch(occurrenceB());
  assert.equal(earlyB.status, 204);
  assert.deepEqual(await evidence(), initial);

  const expiredClock = t.mock.method(Date, "now", () =>
    Date.parse(times.cutoff),
  );
  const countBeforeExpiry = attempts.hosted;
  try {
    assert.equal((await handler.fetch(occurrenceA())).status, 204);
  } finally {
    expiredClock.mock.restore();
  }
  assert.equal(attempts.hosted, countBeforeExpiry);
  assert.deepEqual(await evidence(), initial);

  await administrator.query(
    `UPDATE berth_d1.operation SET emptiness =
    jsonb_set(emptiness, '{target,uuid}', to_jsonb($2::text)) WHERE id = $1`,
    [id, randomUUID()],
  );
  const wrongTarget = await handler.fetch(occurrenceA());
  assert.equal(wrongTarget.status, 204);
  assert.equal(wrongTarget.headers.get("retry-after"), null);
  assert.deepEqual(await evidence(), initial);
  await administrator.query(
    `UPDATE berth_d1.operation SET emptiness =
    jsonb_set(emptiness, '{target,uuid}', to_jsonb($2::text)) WHERE id = $1`,
    [id, target.uuid],
  );

  const wrongEpoch = await load({
    ...settings,
    BERTH_D1_QUALIFICATION_DISPATCH_ID: randomUUID(),
  });
  assert.equal((await wrongEpoch.fetch(occurrenceA())).status, 204);
  assert.deepEqual(await evidence(), initial);

  await administrator.query(
    "UPDATE berth_d1.operation SET closes_at = $2::timestamptz + interval '1 microsecond' WHERE id = $1",
    [id, times.cutoff],
  );
  const wrongCutoff = await handler.fetch(occurrenceA());
  assert.equal(wrongCutoff.status, 204);
  assert.equal(wrongCutoff.headers.get("retry-after"), null);
  assert.deepEqual(await evidence(), initial);
  await administrator.query(
    "UPDATE berth_d1.operation SET closes_at = $2 WHERE id = $1",
    [id, times.cutoff],
  );

  const wrongPriorHash = "9".repeat(64);
  await administrator.query(
    `INSERT INTO berth_d1.schedule_receipt (delivery_hash, operation_id, scheduled_at)
    VALUES ($1, $2, $3::timestamptz + interval '1 microsecond')`,
    [wrongPriorHash, id, times.first],
  );
  const beforeWrongPrior = await evidence();
  assert.equal((await handler.fetch(occurrenceB())).status, 204);
  assert.deepEqual(await evidence(), beforeWrongPrior);
  await administrator.query(
    "DELETE FROM berth_d1.schedule_receipt WHERE delivery_hash = $1",
    [wrongPriorHash],
  );

  const first = await handler.fetch(occurrenceA());
  assert.equal(first.status, 503);
  assert.equal(first.headers.get("retry-after"), "3");
  assert.equal(await first.text(), "");
  const firstEvidence = await evidence();
  assert.deepEqual(firstEvidence, {
    ...initial,
    receipts: [
      {
        delivery_hash: createHash("sha256")
          .update("qualification-a")
          .digest("hex"),
        operation_id: id,
        scheduled_at: new Date(times.first),
      },
    ],
  });

  const retryHandler = await load(settings);
  const retry = await retryHandler.fetch(occurrenceA());
  assert.equal(retry.status, 204);
  assert.equal(retry.headers.get("retry-after"), null);
  assert.equal(
    (await retryHandler.fetch(deliver("new-id-for-a", times.first))).status,
    204,
  );
  assert.deepEqual(await evidence(), firstEvidence);

  assert.equal((await (await load(settings)).fetch(occurrenceB())).status, 204);
  assert.equal((await handler.fetch(occurrenceB())).status, 204);
  assert.deepEqual(await evidence(), {
    receipts: [
      ...firstEvidence.receipts,
      {
        delivery_hash: createHash("sha256")
          .update("qualification-b")
          .digest("hex"),
        operation_id: id,
        scheduled_at: new Date(times.second),
      },
    ],
    requests: [...firstEvidence.requests, { ordinal: 3, kind: "inventory" }],
    operation: {
      ...initial.operation,
      request_count: 3,
      outcome: "succeeded",
      reason: "verified-removal",
    },
  });
  const events = log.mock.calls
    .map(({ arguments: [message] }) => JSON.parse(message))
    .filter((event) => event.d1Qualification !== "binding-validated");
  const evidenceEvent = (
    d1Qualification: string,
    digest: string,
    scheduledAt: string,
  ) => ({
    d1Qualification,
    deliveryHash: createHash("sha256").update(digest).digest("hex"),
    scheduledAt,
  });
  assert.deepEqual(events, [
    evidenceEvent("first-no-claim", "qualification-a", times.first),
    evidenceEvent("first-no-claim", "qualification-a", times.first),
    evidenceEvent("first-no-claim", "qualification-a", times.first),
    evidenceEvent("first-receipt-committed", "qualification-a", times.first),
    evidenceEvent("first-no-claim", "qualification-a", times.first),
    evidenceEvent("first-no-claim", "new-id-for-a", times.first),
    evidenceEvent("synthetic-inventory", "qualification-b", times.second),
  ]);
  assert.deepEqual(attempts, { hosted: 10, rejected: 0 });
});
