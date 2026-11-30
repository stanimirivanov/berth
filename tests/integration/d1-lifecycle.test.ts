import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import pg from "pg";
import type { D1OwnedReceipt } from "../../src/application/d1/contract.ts";
import {
  type D1OwnerRemovalEvidence,
  d1Lifecycle,
} from "../../src/application/d1/lifecycle.ts";
import { d1Management } from "../../src/providers/cloudflare/d1-management.ts";
import {
  postgresD1Ledger,
  postgresD1OwnerEvidence,
} from "../../src/storage/postgres/d1-lifecycle.ts";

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
const administrator = new pg.Pool({ ...config, user: "postgres" });
const executor = new pg.Pool({ ...config, user: "berth_d1_executor" });
const ledger = postgresD1Ledger(executor);
const owner = new pg.Pool({ ...config, user: "berth_d1_owner_evidence" });
let installed = false;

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
});
beforeEach(async () => {
  await administrator.query("TRUNCATE berth_d1.request, berth_d1.operation");
});
after(async () => {
  await executor.end();
  await owner.end();
  if (installed)
    await administrator.query(
      "DROP SCHEMA berth_d1 CASCADE; DROP ROLE berth_d1_executor, berth_d1_owner_evidence",
    );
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
  send: (url: string, method: string) => Response | Promise<Response>,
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
      return send(url, init.method);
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

test("D1 keeps a lost CREATE unresolved until independent fixture evidence identifies its exact dispatch and UUID", async () => {
  const approval = provision();
  let support: unknown;
  let accepted = false;
  const { provider, requests } = intercept((url, method) => {
    if (method === "POST") {
      accepted = true;
      throw Error("Lost response after provider acceptance");
    }
    if (url.endsWith(uuid) && accepted) return success({ name, uuid });
    return listing(accepted ? [{ name, uuid }] : []);
  });
  const correlation = { read: async () => support };
  const app = d1Lifecycle(ledger, provider, correlation);
  assert.equal(await app.approveProvisioning(approval), true);
  await app.deliver(approval.id);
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
  const pending = app.deliver(remove.id);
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
  const approval = provision();
  const { provider, requests } = intercept((_url, method) => {
    if (method === "POST") throw Error("Transport lost before acceptance");
    return listing([]);
  });
  const app = d1Lifecycle(ledger, provider, { read: async () => undefined });
  assert.equal(await app.approveProvisioning(approval), true);
  await app.deliver(approval.id);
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
    closesAt: new Date(Date.now() + 750).toISOString(),
  };
  const callback = Promise.withResolvers<void>();
  const holder = await administrator.connect();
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
  assert.equal(await app.approveProvisioning(approval), true);
  const delivery = app.deliver(approval.id);
  try {
    await Promise.race([
      callback.promise,
      delivery.then(() => assert.fail("CREATE did not deliver a response")),
    ]);
    await delay(Math.max(0, Date.parse(approval.closesAt) - Date.now()) + 20);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await delivery;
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
