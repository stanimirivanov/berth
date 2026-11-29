import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  bucketReviewFixtureReader,
  fixtureBucketScope,
  fixtureOwner,
} from "../../scripts/bucket-review-fixtures.ts";
import {
  bucketProviderFixture,
  bucketProvisioningFixture,
  bucketScheduleRequest,
} from "../fixtures/bucket-provisioning.ts";

const origin = "http://127.0.0.1";
const bucketName = "Fixture.Provisioned";
const reviewPath = "/api/inventory/bucket-review";
const approvalPath = "/api/inventory/bucket-approval";
const cancelPath = "/api/history/cancel-provisioning";

/** Requests use the same bearer and same-origin contract as Infrastructure. */
function ownerRequest(path: string, body?: unknown) {
  const headers = {
    authorization: `Bearer ${fixtureOwner}`,
    origin,
    "sec-fetch-site": "same-origin",
  };
  return body === undefined
    ? new Request(origin + path, { headers })
    : new Request(origin + path, {
        headers: { ...headers, "content-type": "application/json" },
        method: "POST",
        body: JSON.stringify(body),
      });
}

test("owner approval is durable and opens the same operation for repeated approval", async (t) => {
  const fixture = await bucketProvisioningFixture();
  t.after(() => fixture.close());
  const { api } = fixture.restart();
  const review = await api.fetch(
    ownerRequest(`${reviewPath}?name=${bucketName}`),
  );
  assert.equal(review.status, 200);
  const plan = await review.json();
  assert.deepEqual(plan.blockers, []);
  assert.match(plan.approval?.id ?? "", /^[a-f0-9-]{36}$/);
  const [first, second] = await Promise.all([
    api.fetch(ownerRequest(approvalPath, { plan: plan.approval.id })),
    api.fetch(ownerRequest(approvalPath, { plan: plan.approval.id })),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const receipt = await first.json();
  assert.deepEqual(await second.json(), receipt);
  const entry = await api.fetch(
    ownerRequest(`/api/history/${receipt.operation}`),
  );
  assert.equal(entry.status, 200);
  assert.deepEqual((await entry.json()).budgets.normal, {
    used: 0,
    limit: 160,
  });
});

/** Use only the receipt returned by a qualified plan review. */
async function offer(
  api: { fetch(request: Request): Promise<Response> },
  name = bucketName,
  namespace = fixtureBucketScope.namespace,
) {
  const response = await api.fetch(ownerRequest(`${reviewPath}?name=${name}`));
  assert.equal(response.status, 200);
  const plan = await response.json();
  assert.equal(plan.kind, "plan");
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.approval.namespace, namespace);
  return plan;
}

/** Match the History record returned for one saved approval. */
async function detail(
  api: { fetch(request: Request): Promise<Response> },
  operation: string,
) {
  const response = await api.fetch(ownerRequest(`/api/history/${operation}`));
  assert.equal(response.status, 200);
  return response.json();
}

test("a restarted hosted delivery verifies the exact bucket with a protected reserve and retains it past expiry", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        const reading = evidence.allowances?.monthly?.requests.reading;
        if (reading) reading.expiresAt = new Date(now + 2500).toISOString();
        return evidence;
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const plan = await offer(api);
  const other = await offer(api, "Fixture.Competing");
  const invalid = await api.fetch(
    ownerRequest(approvalPath, {
      plan: plan.approval.id,
      name: "Fixture.Tampered",
    }),
  );
  assert.equal(invalid.status, 400);
  const hostile = ownerRequest(approvalPath, { plan: plan.approval.id });
  hostile.headers.set("origin", "https://another-origin.invalid");
  assert.equal((await api.fetch(hostile)).status, 403);
  const [approval, competing] = await Promise.all([
    api.fetch(ownerRequest(approvalPath, { plan: plan.approval.id })),
    api.fetch(ownerRequest(approvalPath, { plan: other.approval.id })),
  ]);
  assert.equal(approval.status, 200);
  assert.equal(competing.status, 409);
  const receipt = await approval.json();
  assert.equal(
    (await detail(api, receipt.operation)).expiresAt,
    plan.approval.executionExpiresAt,
  );
  assert.equal(
    (
      await schedule.fetch(
        new Request(`${origin}/scheduled`, { method: "POST" }),
      )
    ).status,
    401,
  );
  const delivery = "synthetic-duplicate-delivery";
  const outcomes = await Promise.all([
    schedule.fetch(bucketScheduleRequest(delivery)),
    schedule.fetch(bucketScheduleRequest(delivery)),
  ]);
  assert.deepEqual(
    (
      await Promise.all(
        outcomes.map(async (value) => (await value.json()).phase),
      )
    ).sort(),
    ["created", "idle"],
  );
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create"],
  );
  const restarted = fixture.restart();
  assert.equal(
    (
      await (
        await restarted.schedule.fetch(bucketScheduleRequest(delivery))
      ).json()
    ).phase,
    "idle",
  );
  assert.equal(
    (await (await restarted.schedule.fetch(bucketScheduleRequest())).json())
      .phase,
    "verified",
  );
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create", "get"],
  );
  assert.deepEqual(fake.calls[0]?.target, fake.calls[1]?.target);
  const result = await detail(api, receipt.operation);
  assert.equal(result.outcome, "succeeded");
  assert.deepEqual(result.budgets, {
    normal: { used: 2, limit: 160 },
    cleanup: { used: 0, limit: 40 },
  });
  assert.deepEqual(result.unresolved, { requests: 0, mutations: 0 });
  fixture.advanceClock(
    Date.parse(plan.approval.executionExpiresAt) - Date.now() + 1,
  );
  assert.equal(
    (await (await restarted.schedule.fetch(bucketScheduleRequest())).json())
      .phase,
    "idle",
  );
  assert.deepEqual(
    await (
      await api.fetch(ownerRequest(approvalPath, { plan: plan.approval.id }))
    ).json(),
    receipt,
  );
  const inventory = await (
    await api.fetch(ownerRequest("/api/inventory"))
  ).json();
  const created = inventory.items.filter(
    (row: { displayName: string }) => row.displayName === bucketName,
  );
  assert.deepEqual(
    created.map((row: Record<string, unknown>) => ({
      name: row.displayName,
      operation: row.operation,
      namespace: row.namespace,
      region: row.region,
      presence: row.presence,
    })),
    [
      {
        name: bucketName,
        operation: receipt.operation,
        namespace: "bucketReviewFixture",
        region: "eu-frankfurt-1",
        presence: "verified-present",
      },
    ],
  );
  assert.equal(created[0].instance, fake.calls[0]?.target.instance);
  assert.equal(created[0].lastVerifiedAt, created[0].observedAt);
  assert.equal(fake.calls.length, 2);
});

test("an expired committed claim holds the tenancy slot and rejects same-name and duplicate sends", async (t) => {
  const fake = bucketProviderFixture();
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const fixture = await bucketProvisioningFixture(
    undefined,
    {
      ...fake.provider,
      async create(target, configuration, signal) {
        const response = await fake.provider.create(
          target,
          configuration,
          signal,
        );
        started.resolve();
        await reply.promise;
        return response;
      },
    },
    350,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const receipt = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  const pending = schedule.fetch(bucketScheduleRequest());
  await Promise.race([
    started.promise,
    pending.then(async (response) => {
      assert.fail(`Schedule finished before dispatch (${response.status})`);
    }),
  ]);
  assert.deepEqual((await detail(api, receipt.operation)).unresolved, {
    requests: 1,
    mutations: 1,
  });
  assert.equal((await (await pending).json()).phase, "needs-reconciliation");
  const restarted = fixture.restart();
  assert.equal(
    (await (await restarted.schedule.fetch(bucketScheduleRequest())).json())
      .phase,
    "idle",
  );
  reply.resolve();
  const record = await detail(api, receipt.operation);
  assert.equal(record.outcome, "needs-reconciliation");
  assert.deepEqual(record.budgets.normal, { used: 1, limit: 160 });
  assert.deepEqual(record.budgets.cleanup, { used: 0, limit: 40 });
  assert.deepEqual(record.unresolved, { requests: 1, mutations: 1 });
  const replayName = await (
    await api.fetch(ownerRequest(`${reviewPath}?name=${bucketName}`))
  ).json();
  assert.deepEqual(replayName, {
    kind: "history",
    name: bucketName,
    operation: receipt.operation,
  });
  const other = await offer(api, "Fixture.BlockedWhileUncertain");
  assert.equal(
    (await api.fetch(ownerRequest(approvalPath, { plan: other.approval.id })))
      .status,
    409,
  );
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create"],
  );
});

test("a committed create reservation wins against cancellation while the provider response is pending", async (t) => {
  const fake = bucketProviderFixture();
  const dispatched = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async create(target, configuration, signal) {
      dispatched.resolve();
      await release.promise;
      return fake.provider.create(target, configuration, signal);
    },
  });
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const receipt = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  const pending = schedule.fetch(bucketScheduleRequest());
  try {
    await Promise.race([
      dispatched.promise,
      pending.then((response) => {
        assert.fail(
          `Schedule finished before the committed send (${response.status})`,
        );
      }),
    ]);
    const cancel = await fixture
      .restart()
      .api.fetch(ownerRequest(cancelPath, { operation: receipt.operation }));
    assert.equal(cancel.status, 409);
    assert.deepEqual(await cancel.json(), { kind: "rejected" });
    assert.deepEqual((await detail(api, receipt.operation)).unresolved, {
      requests: 1,
      mutations: 1,
    });
    assert.deepEqual(fake.calls, []);
  } finally {
    release.resolve();
    await pending;
  }
  assert.deepEqual(await (await pending).json(), { phase: "created" });
  assert.deepEqual(
    await (await schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "verified" },
  );
  assert.equal((await detail(api, receipt.operation)).outcome, "succeeded");
});

test("fresh plans cannot claim protected cleanup capacity or reuse old post-cutoff headroom", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        const reading = evidence.allowances?.monthly?.requests.reading;
        if (reading) reading.used = 49_791;
        return evidence;
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const old = await offer(api, "Fixture.OldPlan");
  assert.equal(old.requests.remaining, 200);
  const chosen = await offer(api);
  assert.equal(
    (await api.fetch(ownerRequest(approvalPath, { plan: chosen.approval.id })))
      .status,
    200,
  );
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "created",
  );
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "verified",
  );
  assert.equal(
    (await api.fetch(ownerRequest(approvalPath, { plan: old.approval.id })))
      .status,
    409,
  );
  const newReview = await (
    await api.fetch(ownerRequest(`${reviewPath}?name=Fixture.NewPlan`))
  ).json();
  assert.equal(newReview.requests.remaining, 158);
  assert.equal(newReview.requests.reserved, 47);
  assert.deepEqual(newReview.blockers, ["requests-insufficient"]);
});

test("only exact retained removal evidence releases the name for a different managed instance", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  t.after(() => fixture.close());
  const { api, schedule, recordRemoval } = fixture.restart();
  const prior = await offer(api);
  const receipt = await (
    await api.fetch(ownerRequest(approvalPath, { plan: prior.approval.id }))
  ).json();
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "created",
  );
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "verified",
  );
  const saved = await detail(api, receipt.operation);
  const observation = fake.observations.get(bucketName);
  assert.ok(observation);
  fake.observations.delete(bucketName);
  const removal = {
    target: observation,
    providerId: observation.id,
    presence: "verified-absent" as const,
    observedAt: new Date().toISOString(),
  };
  await assert.rejects(
    fixture.restart({ removalAsWriter: true }).recordRemoval(removal),
    { code: "42501" },
  );
  assert.equal(
    await recordRemoval({ ...removal, providerId: `${observation.id}-wrong` }),
    false,
  );
  const stillManaged = await (
    await api.fetch(ownerRequest(`${reviewPath}?name=${bucketName}`))
  ).json();
  assert.equal(stillManaged.kind, "inventory");
  assert.equal(stillManaged.instance.operation, receipt.operation);
  assert.equal(
    await recordRemoval({ ...removal, observedAt: new Date().toISOString() }),
    true,
  );
  const inventory = await (
    await api.fetch(ownerRequest("/api/inventory"))
  ).json();
  assert.equal(
    inventory.items.some(
      (row: { displayName: string }) => row.displayName === bucketName,
    ),
    false,
  );
  const replacement = await offer(api);
  const second = await (
    await api.fetch(
      ownerRequest(approvalPath, { plan: replacement.approval.id }),
    )
  ).json();
  assert.notEqual(second.operation, receipt.operation);
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "created",
  );
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "verified",
  );
  assert.notEqual(
    fake.observations.get(bucketName)?.instance,
    observation.instance,
  );
  assert.deepEqual(await detail(api, receipt.operation), saved);
  assert.deepEqual(
    await (
      await api.fetch(ownerRequest(approvalPath, { plan: prior.approval.id }))
    ).json(),
    receipt,
  );
});

test("a qualified approval never commits create after the current allowance stops qualifying", async (t) => {
  const fake = bucketProviderFixture();
  let headroomLost = false;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        const reading = evidence.allowances?.monthly?.requests.reading;
        if (headroomLost && reading) reading.used = 50_000;
        return evidence;
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const receipt = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  headroomLost = true;
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "idle",
  );
  const record = await detail(api, receipt.operation);
  assert.equal(record.outcome, "active");
  assert.equal(record.provisioning.state, "waiting");
  assert.deepEqual(record.budgets, {
    normal: { used: 0, limit: 160 },
    cleanup: { used: 0, limit: 40 },
  });
  const restarted = fixture.restart();
  assert.deepEqual(await detail(restarted.api, receipt.operation), record);
  const review = await restarted.api.fetch(
    ownerRequest(`${reviewPath}?name=${bucketName}`),
  );
  assert.deepEqual(await review.json(), {
    kind: "history",
    name: bucketName,
    operation: receipt.operation,
  });
  assert.deepEqual(fake.calls, []);
});

test("expired and malformed evidence wait on the original cadence without committing a request", async (t) => {
  const fake = bucketProviderFixture();
  let fixture: Awaited<ReturnType<typeof bucketProvisioningFixture>>;
  let mode: "current" | "ages-during-read" | "malformed" = "current";
  let reads = 0;
  fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        reads++;
        const evidence = await bucketReviewFixtureReader.read(name, now);
        if (mode === "ages-during-read" && evidence.requests) {
          evidence.requests.observedAt = new Date(now - 899_250).toISOString();
          evidence.requests.dispatches = [];
          fixture.advanceClock(1_000);
        }
        if (mode === "malformed" && evidence.requests) {
          Object.assign(evidence.requests, { dispatches: null });
        }
        return evidence;
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const accepted = await api.fetch(
    ownerRequest(approvalPath, { plan: approval.id }),
  );
  assert.equal(accepted.status, 200);
  const { operation } = await accepted.json();
  for (const next of ["ages-during-read", "malformed"] as const) {
    mode = next;
    const before = reads;
    const delivery = await schedule.fetch(bucketScheduleRequest());
    assert.equal(delivery.status, 200);
    assert.deepEqual(await delivery.json(), { phase: "idle" });
    const record = await detail(api, operation);
    assert.equal(record.provisioning.state, "waiting");
    assert.equal(record.expiresAt, approval.executionExpiresAt);
    assert.deepEqual(record.budgets, {
      normal: { used: 0, limit: 160 },
      cleanup: { used: 0, limit: 40 },
    });
    assert.equal(reads, before + 1);
    const early = await schedule.fetch(bucketScheduleRequest());
    assert.deepEqual(await early.json(), { phase: "idle" });
    assert.equal(reads, before + 1);
    fixture.advanceClock(30_001);
  }
  assert.deepEqual(fake.calls, []);
  mode = "current";
  const renewed = await schedule.fetch(bucketScheduleRequest());
  assert.deepEqual(await renewed.json(), { phase: "created" });
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create"],
  );
});

test("a stalled evidence read releases the pre-create boundary for owner cancellation", async (t) => {
  const fake = bucketProviderFixture();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let stall = false;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        if (stall) {
          started.resolve();
          await resume.promise;
        }
        return bucketReviewFixtureReader.read(name, now);
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const accepted = await api.fetch(
    ownerRequest(approvalPath, { plan: approval.id }),
  );
  assert.equal(accepted.status, 200);
  const { operation } = await accepted.json();
  stall = true;
  const delivery = schedule.fetch(bucketScheduleRequest());
  try {
    await Promise.race([
      started.promise,
      delivery.then(() =>
        assert.fail("The delivery never checked saved evidence"),
      ),
    ]);
    const cancelled = await api.fetch(ownerRequest(cancelPath, { operation }));
    assert.equal(cancelled.status, 200);
    assert.deepEqual(await cancelled.json(), { kind: "cancelled" });
    assert.equal(
      (await detail(api, operation)).provisioning.state,
      "cancelled",
    );
  } finally {
    resume.resolve();
    await delivery;
  }
  assert.deepEqual(await (await delivery).json(), { phase: "idle" });
  assert.deepEqual(fake.calls, []);
});

test("cancellation from History wins after an executor claim but before a create reservation", async (t) => {
  const fake = bucketProviderFixture();
  const claimed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart({
    async beforeReservation() {
      claimed.resolve();
      await resume.promise;
    },
  });
  const { approval } = await offer(api);
  const receipt = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  const pending = schedule.fetch(bucketScheduleRequest());
  try {
    await Promise.race([
      claimed.promise,
      pending.then((response) => {
        assert.fail(
          `Schedule finished before reservation (${response.status})`,
        );
      }),
    ]);
    const cancel = () =>
      ownerRequest(cancelPath, { operation: receipt.operation });
    const wrongBearer = cancel();
    wrongBearer.headers.set("authorization", `Bearer ${"a".repeat(40)}`);
    assert.equal((await api.fetch(wrongBearer)).status, 401);
    const foreignOrigin = cancel();
    foreignOrigin.headers.set("origin", "https://foreign.invalid");
    assert.equal((await api.fetch(foreignOrigin)).status, 403);
    assert.equal(
      (
        await api.fetch(
          ownerRequest(cancelPath, {
            operation: receipt.operation,
            extra: true,
          }),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await fixture
          .restart({
            storeScope: { ...fixtureBucketScope, namespace: "otherFixture" },
          })
          .api.fetch(cancel())
      ).status,
      409,
    );
    assert.equal(
      (await fixture.restart({ writeAsReader: true }).api.fetch(cancel()))
        .status,
      503,
    );
    const result = await fixture.restart().api.fetch(cancel());
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { kind: "cancelled" });
    const record = await detail(api, receipt.operation);
    assert.equal(record.provisioning.state, "cancelled");
    assert.equal(record.outcome, "failed");
    assert.equal(record.budgets.normal.used, 0);
    const replay = await api.fetch(cancel());
    assert.equal(replay.status, 200);
    assert.deepEqual(await detail(api, receipt.operation), record);
    assert.deepEqual(
      await (
        await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
      ).json(),
      receipt,
    );
  } finally {
    resume.resolve();
    await pending;
  }
  assert.deepEqual(await (await pending).json(), { phase: "idle" });
  assert.deepEqual(fake.calls, []);
  assert.notEqual((await offer(api)).approval.id, approval.id);
});

test("a restarted scheduler resumes the same approved plan with renewed saved evidence", async (t) => {
  const fake = bucketProviderFixture();
  let rechecks = 0;
  let dropHeadroom = false;
  let evidenceUnavailable = false;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        rechecks++;
        if (evidenceUnavailable)
          throw Error("Synthetic evidence reader interruption");
        const evidence = await bucketReviewFixtureReader.read(name, now);
        const reading = evidence.allowances.monthly?.requests.reading;
        if (reading && dropHeadroom) {
          reading.used = 50_000;
        }
        return evidence;
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const plan = await offer(api);
  const accepted = await api.fetch(
    ownerRequest(approvalPath, { plan: plan.approval.id }),
  );
  assert.equal(accepted.status, 200);
  const { operation } = await accepted.json();
  dropHeadroom = true;
  const delivery = bucketScheduleRequest();
  const duplicate = delivery.clone();
  const beforeWaiting = rechecks;
  assert.deepEqual(await (await schedule.fetch(delivery)).json(), {
    phase: "idle",
  });
  assert.equal(rechecks, beforeWaiting + 1);
  const waiting = await detail(api, operation);
  assert.equal(waiting.provisioning.state, "waiting");
  assert.equal(waiting.expiresAt, plan.approval.executionExpiresAt);
  dropHeadroom = false;
  const restarted = fixture.restart();
  for (const next of [
    duplicate,
    bucketScheduleRequest(),
    bucketScheduleRequest(),
  ]) {
    assert.deepEqual(await (await restarted.schedule.fetch(next)).json(), {
      phase: "idle",
    });
  }
  assert.equal(rechecks, beforeWaiting + 1);
  assert.equal(fake.calls.length, 0);

  evidenceUnavailable = true;
  fixture.advanceClock(31_000);
  assert.deepEqual(
    await (await restarted.schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "idle" },
  );
  const delayed = await detail(api, operation);
  assert.equal(delayed.provisioning.state, "waiting");
  assert.equal(delayed.budgets.normal.used, 0);
  assert.equal(rechecks, beforeWaiting + 2);
  evidenceUnavailable = false;
  const afterReviewExpiry = Date.parse(plan.validUntil) + 31_000;
  assert.ok(afterReviewExpiry < Date.parse(waiting.expiresAt));
  fixture.advanceClock(afterReviewExpiry - Date.now() - 31_000);
  assert.deepEqual(
    await (await restarted.schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "created" },
  );
  assert.deepEqual(
    await (await restarted.schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "verified" },
  );
  const completed = await detail(api, operation);
  assert.equal(completed.outcome, "succeeded");
  assert.equal(completed.expiresAt, waiting.expiresAt);
  assert.deepEqual(completed.budgets, {
    normal: { used: 2, limit: 160 },
    cleanup: { used: 0, limit: 40 },
  });
  assert.deepEqual(
    fake.calls.map(({ action, target }) => [
      action,
      target.name,
      target.namespace,
    ]),
    [
      ["create", bucketName, fixtureBucketScope.namespace],
      ["get", bucketName, fixtureBucketScope.namespace],
    ],
  );
});

test("an old approval retains its original deadline when the waiting ledger is installed", async (t) => {
  const fake = bucketProviderFixture();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const operation = "10000000-0000-4000-8000-000000000003";
  const fixture = await bucketProvisioningFixture(
    undefined,
    fake.provider,
    20_000,
    {
      operation,
      name: bucketName,
      expiresAt,
    },
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  assert.equal((await detail(api, operation)).expiresAt, expiresAt);
  fixture.advanceClock(60_001);
  assert.deepEqual(
    await (await schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "idle" },
  );
  const record = await detail(api, operation);
  assert.equal(record.expiresAt, expiresAt);
  assert.equal(record.provisioning.state, "expired");
  assert.equal(record.budgets.normal.used, 0);
  assert.deepEqual(fake.calls, []);
});

test("waiting stops checking evidence at the cap and expires at the retained deadline", async (t) => {
  const fake = bucketProviderFixture();
  const expiresAt = new Date(Date.now() + 1_200_000).toISOString();
  const operation = "10000000-0000-4000-8000-000000000004";
  let checks = 0;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        checks++;
        const evidence = await bucketReviewFixtureReader.read(name, now);
        return { ...evidence, requests: null };
      },
    },
    fake.provider,
    20_000,
    { operation, name: bucketName, expiresAt },
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  for (let expected = 1; expected <= 30; expected++) {
    const delivery = await schedule.fetch(bucketScheduleRequest());
    assert.deepEqual(await delivery.json(), { phase: "idle" });
    assert.equal(checks, expected);
    fixture.advanceClock(30_001);
  }
  const waiting = await detail(api, operation);
  assert.equal(waiting.provisioning.state, "waiting");
  assert.equal(waiting.expiresAt, expiresAt);
  const due = await schedule.fetch(bucketScheduleRequest());
  assert.deepEqual(await due.json(), { phase: "idle" });
  assert.equal(checks, 30);
  assert.deepEqual(await detail(api, operation), waiting);

  fixture.advanceClock(300_001);
  const expiredDelivery = await schedule.fetch(bucketScheduleRequest());
  assert.deepEqual(await expiredDelivery.json(), { phase: "idle" });
  const expired = await detail(api, operation);
  assert.equal(expired.provisioning.state, "expired");
  assert.equal(expired.expiresAt, expiresAt);
  assert.deepEqual(expired.budgets, waiting.budgets);
  assert.equal(checks, 30);
  assert.deepEqual(fake.calls, []);
});

test("expiry of a queued authorization spends zero requests and makes the name reviewable again", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        if (evidence.requests) {
          const observedAt = new Date(now - 900_000 + 750).toISOString();
          evidence.requests.observedAt = observedAt;
          evidence.requests.dispatches = [];
        }
        return evidence;
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const plan = await offer(api);
  const externalExpiry = new Date(
    Date.parse(plan.reviewedAt) + 750,
  ).toISOString();
  assert.equal(plan.requests.expiresAt, externalExpiry);
  assert.equal(plan.validUntil, externalExpiry);
  const receipt = await (
    await api.fetch(ownerRequest(approvalPath, { plan: plan.approval.id }))
  ).json();
  fixture.advanceClock(
    Date.parse(plan.approval.executionExpiresAt) - Date.now() + 1,
  );
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "idle",
  );
  const record = await detail(api, receipt.operation);
  assert.equal(record.outcome, "failed");
  assert.equal(record.provisioning.state, "expired");
  assert.equal(record.expiresAt, plan.approval.executionExpiresAt);
  assert.equal(
    (
      await api.fetch(
        ownerRequest(cancelPath, { operation: receipt.operation }),
      )
    ).status,
    409,
  );
  assert.deepEqual(record.budgets.normal, { used: 0, limit: 160 });
  assert.deepEqual(fake.calls, []);
  const replacement = await offer(api);
  assert.notEqual(replacement.approval.id, plan.approval.id);
});

test("a returned public bucket cannot become verified private presence", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async get(target, signal) {
      const verified = await fake.provider.get(target, signal);
      return { ...verified, access: "ObjectRead" };
    },
  });
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const receipt = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "created",
  );
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "needs-reconciliation",
  );
  assert.equal(
    (await detail(api, receipt.operation)).outcome,
    "needs-reconciliation",
  );
  const inventory = await (
    await api.fetch(ownerRequest("/api/inventory"))
  ).json();
  const row = inventory.items.find(
    (entry: { displayName: string }) => entry.displayName === bucketName,
  );
  assert.equal(row.presence, "uncertain");
  assert.equal(row.lastVerifiedAt, null);
});

test("only evidence for the exact compartment, namespace and name can approve or dispatch", async (t) => {
  const fake = bucketProviderFixture();
  let mismatch = {};
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        return {
          ...(await bucketReviewFixtureReader.read(name, now)),
          nameTarget: {
            ...fixtureBucketScope,
            name,
            ...mismatch,
          },
        };
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  assert.throws(
    () =>
      fixture.restart({
        applicationScope: {
          ...fixtureBucketScope,
          namespace: "differentFixture",
        },
      }),
    /Invalid managed bucket scope/,
  );
  const { api, schedule } = fixture.restart();
  mismatch = { compartment: "ocid1.compartment.oc1..differentfixture" };
  assert.equal(
    (await api.fetch(ownerRequest(`${reviewPath}?name=${bucketName}`))).status,
    503,
  );
  mismatch = {};
  const { approval } = await offer(api);
  mismatch = { namespace: "differentFixture" };
  assert.equal(
    (await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))).status,
    503,
  );
  mismatch = {};
  assert.equal(
    (await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))).status,
    200,
  );
  mismatch = { name: "Fixture.Different" };
  const accepted = await api.fetch(
    ownerRequest(approvalPath, { plan: approval.id }),
  );
  const { operation } = await accepted.json();
  assert.deepEqual(
    await (await schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "idle" },
  );
  const record = await detail(api, operation);
  assert.equal(record.outcome, "failed");
  assert.equal(record.provisioning.state, "changed");
  assert.deepEqual(fake.calls, []);
  mismatch = {};
  const updated = await offer(api);
  assert.notEqual(updated.approval.id, approval.id);
});

test("an old-scope schedule leaves a fresh same-tenancy approval untouched", async (t) => {
  const fake = bucketProviderFixture();
  const newScope = { ...fixtureBucketScope, namespace: "newFixture" };
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        return {
          ...(await bucketReviewFixtureReader.read(name, now)),
          nameTarget: { ...newScope, name },
        };
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const active = fixture.restart({ storeScope: newScope });
  const { approval } = await offer(active.api, bucketName, newScope.namespace);
  const accepted = await active.api.fetch(
    ownerRequest(approvalPath, { plan: approval.id }),
  );
  assert.equal(accepted.status, 200);
  const { operation } = await accepted.json();
  const queued = await detail(active.api, operation);
  const stale = fixture.restart();
  const ignored = await stale.schedule.fetch(bucketScheduleRequest());
  assert.deepEqual(await ignored.json(), { phase: "idle" });
  assert.deepEqual(await detail(active.api, operation), queued);
  assert.equal(fake.calls.length, 0);
  const current = await active.schedule.fetch(bucketScheduleRequest());
  assert.deepEqual(await current.json(), { phase: "created" });
  assert.deepEqual(
    fake.calls.map(({ target }) => target.namespace),
    [newScope.namespace],
  );
});

test("retained fixture names still open the exact Inventory and History entries when approval is enabled", async (t) => {
  const fixture = await bucketProvisioningFixture();
  t.after(() => fixture.close());
  const { api } = fixture.restart();
  const managed = await (
    await api.fetch(ownerRequest(`${reviewPath}?name=Fixture.Managed`))
  ).json();
  assert.equal(managed.kind, "inventory");
  const page = await api.fetch(ownerRequest("/api/inventory?limit=1"));
  assert.equal(page.status, 200);
  const inventory = await page.json();
  assert.deepEqual(inventory.items, [managed.instance]);
  assert.equal(inventory.next, managed.instance.instance);
  const pending = await (
    await api.fetch(ownerRequest(`${reviewPath}?name=Fixture.Provisioning`))
  ).json();
  assert.equal(pending.kind, "history");
  const record = await detail(api, pending.operation);
  assert.equal(record.operation, pending.operation);
  assert.equal(record.outcome, "needs-reconciliation");
});

test("History lists by approval time with an operation ID tie-breaker across page boundaries", async (t) => {
  const fixture = await bucketProvisioningFixture();
  t.after(() => fixture.close());
  const earlier = "f0000000-0000-4000-8000-000000000008";
  const sameTimeLower = "20000000-0000-4000-8000-000000000008";
  const sameTimeHigher = "30000000-0000-4000-8000-000000000008";
  await fixture.retainApprovals([
    { operation: sameTimeLower, startedAt: "2026-11-25T10:00:00.000123Z" },
    { operation: earlier, startedAt: "2026-11-25T10:00:00.000122Z" },
    { operation: sameTimeHigher, startedAt: "2026-11-25T10:00:00.000123Z" },
  ]);
  const { api } = fixture.restart();
  let cursor = "";
  for (const expected of [
    sameTimeHigher,
    sameTimeLower,
    earlier,
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa22",
  ]) {
    const response = await api.fetch(
      ownerRequest(`/api/history?limit=1${cursor}`),
    );
    assert.equal(response.status, 200);
    const page = await response.json();
    assert.deepEqual(
      page.items.map((item: { operation: string }) => item.operation),
      [expected],
    );
    assert.equal(page.next, expected);
    cursor = `&before=${page.next}`;
  }
});

test("the reader connection cannot approve or dispatch a bucket operation", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  t.after(() => fixture.close());
  const { api } = fixture.restart();
  const { approval } = await offer(api);
  const readOnly = fixture.restart({ writeAsReader: true });
  const pending = ownerRequest(approvalPath, { plan: approval.id });
  assert.equal((await readOnly.api.fetch(pending)).status, 503);
  assert.equal(
    (await readOnly.api.fetch(ownerRequest("/api/history"))).status,
    200,
  );
  const accepted = await api.fetch(
    ownerRequest(approvalPath, { plan: approval.id }),
  );
  assert.equal(accepted.status, 200);
  const receipt = await accepted.json();
  assert.equal(
    (await readOnly.schedule.fetch(bucketScheduleRequest())).status,
    503,
  );
  assert.equal((await detail(api, receipt.operation)).outcome, "active");
  assert.deepEqual(fake.calls, []);
});

test("qualification time is counted once against the committed request lease", async (t) => {
  const fake = bucketProviderFixture();
  let dispatching = false;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        if (dispatching) await delay(1900);
        return bucketReviewFixtureReader.read(name, now);
      },
    },
    fake.provider,
    3000,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const accepted = await api.fetch(
    ownerRequest(approvalPath, { plan: approval.id }),
  );
  assert.equal(accepted.status, 200);
  dispatching = true;
  const delivery = await schedule.fetch(bucketScheduleRequest());
  assert.equal(delivery.status, 200);
  assert.deepEqual(await delivery.json(), { phase: "created" });
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create"],
  );
});
