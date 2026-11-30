import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  bucketApprovalPath,
  bucketCancellationPath,
  bucketReviewPath,
  bucketVerificationPath,
} from "../../contracts/bucket-review-path.ts";
import {
  bucketTeardownApprovalPath,
  bucketTeardownReviewPath,
} from "../../contracts/bucket-teardown.ts";
import type { OwnerTeardownEvidence } from "../../src/application/bucket-provisioning/owner-teardown-evidence.ts";
import { fixtureRetryOwner } from "../fixtures/bucket-provisioning.ts";
import {
  managedFixtureAction,
  managedFixtureOrigin,
  managedFixtureRead,
  managedFixtureScope,
  managedFixtureTrigger,
  managedHostingFixture,
} from "../fixtures/managed-bucket-host.ts";

/** Emulate a signed native delivery and keep the browser credential out of the schedule path. */
function delivery(id = randomUUID(), trigger = managedFixtureTrigger) {
  return new Request(`${managedFixtureOrigin}/scheduled`, {
    method: "POST",
    headers: { "x-neon-trigger-invocation-id": id },
    body: JSON.stringify({
      version: 1,
      invocation_id: id,
      trigger: { type: "schedule", id: trigger },
      data: { scheduled_at: new Date().toISOString() },
    }),
  });
}

/** Match the closed server-to-server headers produced by the managed Pages boundary. */
function request(path: string, token = managedFixtureAction, body?: unknown) {
  const headers = {
    authorization: `Bearer ${token}`,
    origin: managedFixtureOrigin,
  };
  return body === undefined
    ? new Request(managedFixtureOrigin + path, { headers })
    : new Request(managedFixtureOrigin + path, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
}

test("managed host authorizes against database evidence and completes exactly one signed lifecycle", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const api = fixture.restart();
  const reviewOf = (name: string) =>
    request(`${bucketReviewPath}?name=${name}`);
  const name = "Fixture.Hosted";
  assert.equal((await api.fetch(request("/api/inventory"))).status, 401);
  assert.equal(
    (
      await api.fetch(
        request(`${bucketReviewPath}?name=${name}`, managedFixtureRead),
      )
    ).status,
    401,
  );
  assert.equal(
    (await api.fetch(request("/api/owner-teardown-evidence"))).status,
    404,
  );
  assert.equal(
    (await api.fetch(delivery(undefined, "incorrect-trigger"))).status,
    400,
  );
  assert.equal(
    (
      await api.fetch(
        new Request(`${managedFixtureOrigin}/scheduled`, { method: "POST" }),
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await fixture
        .restart({ BERTH_MANAGED_READ_TOKEN: managedFixtureAction })
        .fetch(request("/api/inventory", managedFixtureRead))
    ).status,
    503,
  );
  assert.equal(
    (
      await fixture
        .restart({
          BERTH_MANAGED_READ_DATABASE_URL:
            "postgresql://postgres@localhost/neondb",
        })
        .fetch(request("/api/inventory", managedFixtureRead))
    ).status,
    503,
  );
  assert.equal(
    (await api.fetch(reviewOf("Fixture.RootCollision"))).status,
    200,
  );
  assert.deepEqual(
    await (await api.fetch(reviewOf("Fixture.RootCollision"))).json(),
    { kind: "collision", name: "Fixture.RootCollision" },
  );

  for (const discovery of [
    { ...fixture.nameEvidence.discovery, tenancy: undefined },
    { ...fixture.nameEvidence.discovery, region: undefined },
    {
      ...fixture.nameEvidence.discovery,
      tenancy: "ocid1.tenancy.oc1..foreignfixture",
    },
    { ...fixture.nameEvidence.discovery, region: "us-ashburn-1" },
  ]) {
    const response = await fixture
      .restart({
        BERTH_MANAGED_NAME_EVIDENCE: JSON.stringify({
          ...fixture.nameEvidence,
          discovery,
        }),
      })
      .fetch(reviewOf(name));
    assert.equal(response.status, 200);
    const blocked = await response.json();
    assert.ok(blocked.blockers.includes("name-unverified"));
    assert.equal(blocked.approval, undefined);
  }

  for (const nameEvidence of [
    undefined,
    JSON.stringify({
      ...fixture.nameEvidence,
      pages: fixture.nameEvidence.pages.slice(1),
    }),
    JSON.stringify({
      ...fixture.nameEvidence,
      pages: fixture.nameEvidence.pages.map((page) => ({
        ...page,
        nextPage: "more",
      })),
    }),
    JSON.stringify({
      ...fixture.nameEvidence,
      scope: { ...fixture.nameEvidence.scope, region: "us-ashburn-1" },
    }),
    JSON.stringify({
      ...fixture.nameEvidence,
      pages: fixture.nameEvidence.pages.map((page) => ({
        ...page,
        observedAt: new Date(Date.now() - 16 * 60_000).toISOString(),
      })),
    }),
  ]) {
    const response = await fixture
      .restart({ BERTH_MANAGED_NAME_EVIDENCE: nameEvidence })
      .fetch(reviewOf(name));
    assert.equal(response.status, 200);
    const blocked = await response.json();
    assert.ok(blocked.blockers.includes("name-unverified"));
    assert.equal(blocked.approval, undefined);
  }
  const missingActivity = await fixture
    .restart({ BERTH_MANAGED_REQUEST_ACTIVITY: undefined })
    .fetch(reviewOf(name));
  assert.ok(
    (await missingActivity.json()).blockers.includes(
      "request-accounting-unverified",
    ),
  );
  assert.deepEqual(fixture.wire.calls, []);

  await fixture.admin.query(
    "GRANT EXECUTE ON FUNCTION berth_oci_allowances.storage_snapshot(text) TO berth_bucket_allowance_reader WITH GRANT OPTION",
  );
  try {
    const response = await fixture.restart().fetch(reviewOf(name));
    assert.equal(response.status, 200);
    const blocked = await response.json();
    assert.ok(blocked.blockers.includes("storage-unverified"));
    assert.equal(blocked.approval, undefined);
    assert.deepEqual(fixture.wire.calls, []);
  } finally {
    await fixture.admin.query(
      "REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION berth_oci_allowances.storage_snapshot(text) FROM berth_bucket_allowance_reader",
    );
  }

  const review = await api.fetch(reviewOf(name));
  assert.equal(review.status, 200);
  const plan = await review.json();
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.limits.operation, 160);
  assert.equal(plan.limits.cleanup, 40);
  assert.ok(plan.approval.id);
  const approvals = await Promise.all(
    [api, fixture.restart()].map((host) =>
      host.fetch(
        request(bucketApprovalPath, managedFixtureAction, {
          plan: plan.approval.id,
        }),
      ),
    ),
  );
  assert.ok(approvals.every((response) => response.status === 200));
  const [first, replay] = approvals;
  assert.ok(first && replay);
  const { operation } = await first.json();
  assert.equal((await replay.json()).operation, operation);
  const id = randomUUID();
  await fixture.admin.query(
    "GRANT UPDATE (removed_at) ON berth_bucket.operation TO berth_bucket_writer",
  );
  assert.equal((await fixture.restart().fetch(delivery(id))).status, 503);
  await fixture.admin.query(
    "REVOKE UPDATE (removed_at) ON berth_bucket.operation FROM berth_bucket_writer",
  );
  await fixture.admin.query(
    "GRANT INSERT (plan) ON berth_bucket.operation TO berth_bucket_settlement",
  );
  assert.equal((await fixture.restart().fetch(delivery(id))).status, 503);
  await fixture.admin.query(
    "REVOKE INSERT (plan) ON berth_bucket.operation FROM berth_bucket_settlement",
  );
  for (const capability of [
    "USAGE ON SCHEMA berth_bucket TO berth_bucket_writer",
    "SELECT ON berth_bucket.operation TO berth_bucket_writer",
    "INSERT (plan) ON berth_bucket.operation TO berth_bucket_writer",
  ]) {
    await fixture.admin.query(`GRANT ${capability} WITH GRANT OPTION`);
    try {
      assert.equal(
        (await fixture.restart().fetch(delivery(id))).status,
        503,
        capability,
      );
      assert.deepEqual(fixture.wire.calls, []);
    } finally {
      await fixture.admin.query(
        `REVOKE GRANT OPTION FOR ${capability.replace(" TO ", " FROM ")}`,
      );
    }
  }
  assert.deepEqual(fixture.wire.calls, []);

  const creation = await fixture.restart().fetch(delivery(id));
  assert.deepEqual(fixture.wire.failures, []);
  assert.deepEqual(await creation.json(), { phase: "created" });
  assert.deepEqual(await (await fixture.restart().fetch(delivery(id))).json(), {
    phase: "idle",
  });
  assert.deepEqual(await (await fixture.restart().fetch(delivery())).json(), {
    phase: "verified",
  });
  const history = await (
    await api.fetch(request(`/api/history/${operation}`, managedFixtureRead))
  ).json();
  assert.deepEqual(history.budgets.normal, { used: 2, limit: 160 });
  assert.deepEqual(history.budgets.cleanup, { used: 0, limit: 40 });
  assert.equal(history.verdict, "partial");
  const inventory = await (
    await api.fetch(request("/api/inventory", managedFixtureRead))
  ).json();
  assert.equal(inventory.items[0].presence, "verified-present");
  const instance = inventory.items[0].instance;
  const verification = await api.fetch(
    request(bucketVerificationPath, managedFixtureAction, { instance }),
  );
  assert.equal(verification.status, 200);
  assert.equal((await verification.json()).kind, "verified-present");
  const teardownReview = await api.fetch(
    request(bucketTeardownReviewPath, managedFixtureAction, { instance }),
  );
  assert.equal(teardownReview.status, 200);
  const teardownPlan = await teardownReview.json();
  const approval = await api.fetch(
    request(bucketTeardownApprovalPath, managedFixtureAction, {
      plan: teardownPlan.id,
    }),
  );
  assert.equal(approval.status, 200);
  const teardown = (await approval.json()).operation;
  const deleteDelivery = randomUUID();
  await fixture.admin.query(
    "REVOKE UPDATE (removed_at) ON berth_bucket.operation FROM berth_bucket_settlement",
  );
  assert.equal(
    (await fixture.restart().fetch(delivery(deleteDelivery))).status,
    503,
  );
  assert.deepEqual(fixture.wire.calls, ["create", "get", "get"]);
  await fixture.admin.query(
    "GRANT UPDATE (removed_at) ON berth_bucket.operation TO berth_bucket_settlement",
  );
  assert.deepEqual(
    await (await fixture.restart().fetch(delivery(deleteDelivery))).json(),
    { phase: "removed" },
  );
  assert.deepEqual(
    await (await fixture.restart().fetch(delivery(deleteDelivery))).json(),
    { phase: "idle" },
  );
  const removed = await (
    await api.fetch(request(`/api/history/${teardown}`, managedFixtureRead))
  ).json();
  assert.equal(removed.teardown?.state, "removed");
  assert.deepEqual(
    (
      await (
        await api.fetch(
          request(`/api/inventory?instance=${instance}`, managedFixtureRead),
        )
      ).json()
    ).items,
    [],
  );
  assert.deepEqual(fixture.wire.failures, []);
  assert.deepEqual(fixture.wire.calls, [
    "create",
    "get",
    "get",
    "get",
    "objects",
    "versions",
    "uploads",
    "get",
    "delete",
    "absence",
  ]);
});

test("signed response loss preserves hosted accounting and admits independent removal evidence", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const api = fixture.restart();
  const history = async (operation: string) => {
    const response = await api.fetch(
      request(`/api/history/${operation}`, managedFixtureRead),
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  const inventory = async () =>
    (await api.fetch(request("/api/inventory", managedFixtureRead))).json();
  const provision = async (name: string) => {
    const review = await api.fetch(request(`${bucketReviewPath}?name=${name}`));
    const result = await api.fetch(
      request(bucketApprovalPath, managedFixtureAction, {
        plan: (await review.json()).approval.id,
      }),
    );
    assert.equal(result.status, 200);
    return (await result.json()).operation as string;
  };
  const cancelled = await provision("Fixture.Cancelled");
  const cancellation = await api.fetch(
    request(bucketCancellationPath, managedFixtureAction, {
      operation: cancelled,
    }),
  );
  assert.equal(cancellation.status, 200);
  assert.equal((await history(cancelled)).provisioning.state, "cancelled");
  assert.deepEqual(await (await fixture.restart().fetch(delivery())).json(), {
    phase: "idle",
  });
  assert.deepEqual(fixture.wire.calls, []);

  const name = "Fixture.OwnerRemoval";
  const operation = await provision(name);
  fixture.wire.behavior.loseCreate = true;
  const create = delivery();
  assert.deepEqual(
    await (await fixture.restart().fetch(create.clone())).json(),
    { phase: "needs-reconciliation" },
  );
  assert.deepEqual(await (await fixture.restart().fetch(create)).json(), {
    phase: "idle",
  });
  assert.deepEqual((await history(operation)).unresolved, {
    requests: 1,
    mutations: 1,
  });
  const retry = (path: string, token: string) =>
    api.fetch(
      new Request(`${managedFixtureOrigin}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
  assert.equal(
    (await retry(`/api/retry/operations/${operation}`, managedFixtureAction))
      .status,
    401,
  );
  const signedIn = await retry("/api/retry/session", fixtureRetryOwner);
  assert.equal(signedIn.status, 200);
  const { session } = await signedIn.json();
  const reconciled = await retry(`/api/retry/operations/${operation}`, session);
  assert.equal(reconciled.status, 200);
  assert.equal((await reconciled.json()).result, "owned-instance");
  const current = (await inventory()).items[0];
  assert.equal(current.presence, "verified-present");

  const review = await api.fetch(
    request(bucketTeardownReviewPath, managedFixtureAction, {
      instance: current.instance,
    }),
  );
  assert.equal(review.status, 200);
  const plan = await review.json();
  assert.equal(plan.requestLimit, 7);
  const accepted = await api.fetch(
    request(bucketTeardownApprovalPath, managedFixtureAction, {
      plan: plan.id,
    }),
  );
  assert.equal(accepted.status, 200);
  const teardown = (await accepted.json()).operation;
  fixture.wire.behavior.loseDelete = true;
  const deletion = await fixture.restart().fetch(delivery());
  assert.deepEqual(fixture.wire.failures, []);
  assert.deepEqual(await deletion.json(), { phase: "removal-unconfirmed" });
  const uncertainInventory = (await inventory()).items;
  assert.equal(uncertainInventory[0].presence, "uncertain");
  const unresolved = await history(teardown);
  assert.equal(unresolved.outcome, "needs-reconciliation");
  assert.deepEqual(unresolved.budgets.cleanup, { used: 6, limit: 7 });
  assert.deepEqual(unresolved.unresolved, { requests: 1, mutations: 1 });

  const role = fixture.testRole("removal");
  await role.connect();
  try {
    for (const sql of [
      "UPDATE berth_bucket.teardown SET state = 'removed'",
      "UPDATE berth_bucket.teardown SET lease = NULL",
      "UPDATE berth_bucket.teardown_request SET charged_at = clock_timestamp()",
      "INSERT INTO berth_bucket.teardown_request (step) VALUES (5)",
      "UPDATE berth_bucket.operation SET state = 'succeeded'",
    ])
      await assert.rejects(role.query(sql), { code: "42501" });
  } finally {
    await role.end();
  }
  await assert.rejects(
    async () => {
      const usage = fixture.testRole("allowance");
      await usage.connect();
      try {
        await usage.query(
          "INSERT INTO berth_bucket.delivery (id, tenancy) VALUES ('synthetic', 'synthetic')",
        );
      } finally {
        await usage.end();
      }
    },
    { code: "42501" },
  );

  const target = { ...managedFixtureScope, name, instance: current.instance };
  assert.deepEqual(fixture.wire.ownerCalls, []);
  const owner = fixture.independentOwnerProvider();
  const signal = AbortSignal.timeout(5000);
  const identity = await owner(
    "identity",
    target,
    fixture.wire.id,
    null,
    signal,
  );
  assert.equal(identity.kind, "identified");
  assert.equal(identity.bucket.id, fixture.wire.id);
  for (const step of ["objects", "versions", "uploads"] as const) {
    assert.deepEqual(
      await owner(step, target, identity.bucket.id, identity.revision, signal),
      { kind: "empty" },
    );
  }
  assert.deepEqual(
    await owner(
      "revision",
      target,
      identity.bucket.id,
      identity.revision,
      signal,
    ),
    identity,
  );
  // The synthetic provider's HTTP Date has whole-second precision and intake requires proof after approval.
  await delay(1000 - (Date.now() % 1000));
  const deleted = await owner(
    "delete",
    target,
    identity.bucket.id,
    identity.revision,
    signal,
  );
  assert.equal(deleted.kind, "deleted");
  const absent = await owner(
    "absence",
    target,
    identity.bucket.id,
    identity.revision,
    signal,
  );
  assert.equal(absent.kind, "absent");
  const observedAt = absent.receipt.observedAt;
  const evidence: OwnerTeardownEvidence = {
    target: absent.target,
    teardown,
    providerId: absent.providerId,
    observedAt,
    presence: "verified-absent",
    deletion: {
      kind: "conditional-delete",
      revision: absent.revision,
      status: 204,
      requestId: deleted.receipt.requestId,
      acknowledgedAt: deleted.receipt.observedAt,
    },
    absence: {
      kind: "complete-authenticated-listing",
      scope: absent.target,
      status: 200,
      requestId: absent.receipt.requestId,
    },
  };
  assert.match(evidence.deletion.requestId, /^owner\/DELETE\//);
  assert.match(evidence.absence.requestId, /^owner\/GET\//);
  assert.deepEqual((await inventory()).items, uncertainInventory);
  const submit = fixture.independentIntake();
  assert.equal(
    await submit({
      ...evidence,
      absence: {
        ...evidence.absence,
        scope: { ...target, namespace: "wrong" },
      },
    }),
    "rejected",
  );
  assert.equal(await submit(evidence), "recorded");
  assert.equal(await fixture.independentIntake()(evidence), "already-recorded");
  assert.deepEqual(await history(teardown), {
    ...unresolved,
    teardown: { ...unresolved.teardown, ownerRemovedAt: observedAt },
  });
  assert.deepEqual((await inventory()).items, []);
  assert.deepEqual(fixture.wire.failures, []);
  assert.deepEqual(fixture.wire.ownerCalls, [
    "get",
    "objects",
    "versions",
    "uploads",
    "get",
    "delete",
    "absence",
  ]);
  assert.deepEqual(fixture.wire.calls, [
    "create",
    "get",
    "get",
    "objects",
    "versions",
    "uploads",
    "get",
    "delete",
  ]);
});
