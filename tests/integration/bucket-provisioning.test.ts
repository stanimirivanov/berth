import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { decodeInventoryPage } from "../../contracts/inventory.ts";
import {
  bucketReviewFixtureReader,
  fixtureBucketScope,
  fixtureOwner,
} from "../../scripts/bucket-review-fixtures.ts";
import type { BucketVerificationObservation } from "../../src/application/bucket-provisioning/contract.ts";
import type { OwnerTeardownEvidence } from "../../src/application/bucket-provisioning/owner-teardown-evidence.ts";
import { postgresBucketProvisioning } from "../../src/storage/postgres/bucket-provisioning.ts";
import {
  bucketProviderFixture,
  bucketProvisioningFixture,
  bucketScheduleRequest,
  fixtureRetryOwner,
  savedBucketReviewFixtureReader,
} from "../fixtures/bucket-provisioning.ts";

const origin = "http://127.0.0.1";
const bucketName = "Fixture.Provisioned";
const reviewPath = "/api/inventory/bucket-review";
const approvalPath = "/api/inventory/bucket-approval";
const cancelPath = "/api/history/cancel-provisioning";
const verifyPath = "/api/inventory/verify-bucket";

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

test("the approved scheduled start survives restarts and early and late deliveries spend no provider requests", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  t.after(() => fixture.close());
  const { api } = fixture.restart();
  const startsAt = new Date(fixture.now() + 120_000).toISOString();
  const query = new URLSearchParams({ name: bucketName, startsAt });
  const review = await api.fetch(ownerRequest(`${reviewPath}?${query}`));
  assert.equal(review.status, 200);
  const plan = await review.json();
  assert.equal(plan.approval.executionStartsAt, startsAt);
  assert.equal(plan.validUntil, startsAt);
  assert.equal(
    (
      await api.fetch(
        ownerRequest(approvalPath, { plan: plan.approval.id, startsAt }),
      )
    ).status,
    400,
  );
  const approved = await api.fetch(
    ownerRequest(approvalPath, { plan: plan.approval.id }),
  );
  assert.equal(approved.status, 200);
  const receipt = await approved.json();
  const early = fixture.restart();
  assert.deepEqual(
    await (await early.schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "idle" },
  );
  const queued = await detail(early.api, receipt.operation);
  assert.equal(queued.provisioning.state, "queued");
  assert.equal(queued.scheduledStartAt, startsAt);
  assert.equal(queued.expiresAt, plan.approval.executionExpiresAt);

  fixture.advanceClock(Date.parse(queued.expiresAt) - fixture.now() + 100);
  const late = fixture.restart();
  assert.deepEqual(
    await (await late.schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "idle" },
  );
  assert.deepEqual(fake.calls, []);
  const expired = await detail(late.api, receipt.operation);
  assert.equal(expired.provisioning.state, "expired");
  assert.equal(expired.scheduledStartAt, startsAt);
  assert.equal(expired.expiresAt, queued.expiresAt);
  assert.deepEqual(expired.budgets, {
    normal: { used: 0, limit: 160 },
    cleanup: { used: 0, limit: 40 },
  });
});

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
      async create(target, configuration, signal, dispatch) {
        const response = await fake.provider.create(
          target,
          configuration,
          signal,
          dispatch,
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
    async create(target, configuration, signal, dispatch) {
      dispatched.resolve();
      await release.promise;
      return fake.provider.create(target, configuration, signal, dispatch);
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
  const refresh = fixture.nameRefresh();
  assert.equal(
    (await refresh.start("before-verified-removal", "standard")).kind,
    "accepted",
  );
  fixture.advanceClock(600_001);
  assert.equal(
    await recordRemoval({ ...removal, observedAt: new Date().toISOString() }),
    true,
  );
  fixture.advanceClock(-600_001);
  assert.equal((await refresh.status()).attempt?.gap, "expired");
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

/** Send the same bodyless Retry controls used by the operation detail. */
function retryRequest(path: string, credential: string, method = "GET") {
  return new Request(origin + path, {
    method,
    headers: { authorization: `Bearer ${credential}` },
  });
}

/** Unlock a new short-lived owner action session. */
async function retrySignIn(api: {
  fetch(request: Request): Promise<Response>;
}) {
  const response = await api.fetch(
    retryRequest("/api/retry/session", fixtureRetryOwner, "POST"),
  );
  assert.equal(response.status, 200);
  return (await response.json()).session as string;
}

test("Retry recovers a late create on the original managed instance after expiry", async (t) => {
  const fake = bucketProviderFixture();
  const send = Promise.withResolvers<() => Promise<unknown>>();
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async create(target, configuration, signal, dispatch) {
      send.resolve(() =>
        fake.provider.create(target, configuration, signal, dispatch),
      );
      throw Error("Synthetic response lost before the create completes");
    },
  });
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "needs-reconciliation",
  );
  const original = await detail(api, operation);
  const path = `/api/retry/operations/${operation}`;
  assert.equal(
    (await api.fetch(retryRequest(path, fixtureOwner, "POST"))).status,
    401,
  );
  const session = await retrySignIn(api);
  const stopped = await (
    await api.fetch(retryRequest(path, session, "POST"))
  ).json();
  assert.equal(stopped.stage, "needs-attention");
  assert.equal(stopped.reason, "unresolved-prior-write");
  const restart = fixture.restart();
  assert.deepEqual(
    await (await restart.api.fetch(retryRequest(path, session, "POST"))).json(),
    stopped,
  );
  assert.equal(fake.calls.length, 1);
  const other = await offer(api, "Fixture.StillBlocked");
  assert.equal(
    (await api.fetch(ownerRequest(approvalPath, { plan: other.approval.id })))
      .status,
    409,
  );
  await (await send.promise)();
  fixture.advanceClock(16 * 60_000);
  assert.equal(
    (await restart.api.fetch(retryRequest(path, session, "POST"))).status,
    401,
  );
  const renewed = await retrySignIn(restart.api);
  const verified = await (
    await restart.api.fetch(retryRequest(path, renewed, "POST"))
  ).json();
  assert.equal(verified.stage, "completed");
  assert.equal(verified.scope, "after-expiry");
  assert.equal(verified.result, "owned-instance");
  assert.ok(Date.parse(verified.observedAt) >= Date.parse(original.expiresAt));
  const history = await detail(restart.api, operation);
  assert.equal(history.expiresAt, original.expiresAt);
  assert.equal(history.outcome, original.outcome);
  assert.deepEqual(history.budgets.cleanup, { used: 0, limit: 40 });
  const items = await (
    await restart.api.fetch(ownerRequest("/api/inventory"))
  ).json();
  const instance = items.items.find(
    (row: { operation: string }) => row.operation === operation,
  );
  assert.equal(instance.instance, fake.calls.at(-1)?.target.instance);
  assert.equal(instance.presence, "verified-present");
  assert.equal(instance.lastVerifiedAt, verified.observedAt);
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["get", "create", "get"],
  );
});

test("Retry only schedules another create after exact terminal proof and fresh linked approval", async (t) => {
  const fake = bucketProviderFixture();
  const dispatched: string[] = [];
  let proofIsExact = false;
  const saved = savedBucketReviewFixtureReader();
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await saved.read(name, now);
        const reading = evidence.allowances.monthly?.requests.reading;
        if (proofIsExact && reading) reading.used = 49_925;
        return evidence;
      },
    },
    {
      ...fake.provider,
      async create(target, configuration, signal, dispatch) {
        dispatched.push(dispatch);
        if (dispatched.length === 1) throw Error("Synthetic uncertain create");
        return fake.provider.create(target, configuration, signal, dispatch);
      },
      async inspect(_target, dispatch) {
        assert.equal(dispatch, dispatched[0]);
        return {
          kind: "create-cannot-complete",
          dispatch: proofIsExact ? dispatch : "unrelated",
        };
      },
    },
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  const original = await detail(api, operation);
  const path = `/api/retry/operations/${operation}`;
  const session = await retrySignIn(api);
  const stopped = await (
    await api.fetch(retryRequest(path, session, "POST"))
  ).json();
  assert.equal(stopped.reason, "unresolved-prior-write");
  proofIsExact = true;
  fixture.advanceClock(16 * 60_000);
  const renewed = await retrySignIn(api);
  const noWrite = await (
    await api.fetch(retryRequest(path, renewed, "POST"))
  ).json();
  assert.equal(noWrite.result, "safe-write-needed");
  const proposal = await (
    await api.fetch(retryRequest(`${path}/continuation`, renewed))
  ).json();
  assert.equal(proposal.stage, "waiting-for-approval");
  assert.equal(proposal.target.bucket, bucketName);
  assert.deepEqual(proposal.steps, ["create-bucket", "verify-bucket"]);
  assert.deepEqual(proposal.limits, { normal: 2, cleanup: 40 });
  const usage = async () =>
    (
      await api.fetch(ownerRequest(`${reviewPath}?name=Fixture.AfterRetry`))
    ).json();
  assert.equal((await usage()).requests.reserved, 47);
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "idle",
  );
  assert.equal(dispatched.length, 1);
  const retryApprovalPath = `${path}/proposals/${proposal.proposal}/approve`;
  const approve = () =>
    api.fetch(retryRequest(retryApprovalPath, renewed, "POST"));
  const [first, duplicate] = await Promise.all([approve(), approve()]);
  assert.equal(first.status, 200);
  const approved = await first.json();
  assert.deepEqual(await duplicate.json(), approved);
  assert.equal(approved.continuation, proposal.proposal);
  assert.equal((await usage()).requests.reserved, 49);

  const restart = fixture.restart();
  const delivery = bucketScheduleRequest();
  const repeat = delivery.clone();
  assert.equal(
    (await (await restart.schedule.fetch(delivery)).json()).phase,
    "created",
  );
  assert.equal(
    (await (await restart.schedule.fetch(repeat)).json()).phase,
    "idle",
  );
  assert.equal(
    (await (await restart.schedule.fetch(bucketScheduleRequest())).json())
      .phase,
    "verified",
  );
  const completed = await (
    await restart.api.fetch(retryRequest(`${path}/continuation`, renewed))
  ).json();
  assert.equal(completed.continuation, proposal.proposal);
  assert.equal(completed.stage, "completed");
  assert.equal(completed.progress, "completed");
  assert.deepEqual(completed.requests, { spent: 2, unresolved: 0 });
  assert.notEqual(dispatched[0], dispatched[1]);
  assert.equal(dispatched.length, 2);
  const history = await detail(api, operation);
  assert.equal(history.outcome, original.outcome);
  assert.equal(history.expiresAt, original.expiresAt);
  assert.deepEqual(history.budgets.normal, { used: 2, limit: 160 });
  assert.deepEqual(history.budgets.cleanup, original.budgets.cleanup);
  assert.equal(history.unresolved.mutations, 0);
  const allowance = await (
    await api.fetch(ownerRequest(`${reviewPath}?name=Fixture.AfterRetry`))
  ).json();
  assert.equal(allowance.requests.uncertain, 2);
  assert.equal(allowance.requests.unreported, 4);
  assert.equal(allowance.requests.reserved, 47);
  fixture.advanceClock(301_000);
  const laterReading = await usage();
  assert.equal(laterReading.requests.uncertain, 2);
  assert.equal(laterReading.requests.unreported, 1);
});

test("a changed request accounting cutoff invalidates an otherwise identical Retry proposal", async (t) => {
  const saved = savedBucketReviewFixtureReader();
  let cutoffShift = 0;
  let creates = 0;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await saved.read(name, now);
        const reading = evidence.allowances.monthly?.requests.reading;
        if (cutoffShift && reading?.accountingCutoff) {
          const cutoff = new Date(
            Date.parse(reading.accountingCutoff) + cutoffShift,
          ).toISOString();
          reading.accountingCutoff = cutoff;
          reading.reportedThrough = cutoff;
        }
        return evidence;
      },
    },
    {
      ...bucketProviderFixture().provider,
      async create() {
        creates++;
        throw Error("Synthetic create response lost");
      },
      async inspect(_target, dispatch) {
        return { kind: "create-cannot-complete", dispatch };
      },
    },
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  fixture.advanceClock(16 * 60_000);
  const path = `/api/retry/operations/${operation}`;
  const session = await retrySignIn(api);
  await api.fetch(retryRequest(path, session, "POST"));
  const proposal = await (
    await api.fetch(retryRequest(`${path}/continuation`, session))
  ).json();
  assert.equal(proposal.stage, "waiting-for-approval");
  cutoffShift = 1;
  const approved = await api.fetch(
    retryRequest(
      `${path}/proposals/${proposal.proposal}/approve`,
      session,
      "POST",
    ),
  );
  assert.equal(approved.status, 409);
  const renewed = await retrySignIn(api);
  await api.fetch(retryRequest(path, renewed, "POST"));
  const replacement = await (
    await api.fetch(retryRequest(`${path}/continuation`, renewed))
  ).json();
  assert.equal(replacement.stage, "waiting-for-approval");
  assert.equal(
    (
      await api.fetch(
        retryRequest(
          `${path}/proposals/${replacement.proposal}/approve`,
          renewed,
          "POST",
        ),
      )
    ).status,
    200,
  );
  cutoffShift = 2;
  assert.deepEqual(
    await (await schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "idle" },
  );
  assert.equal(creates, 1);
});

test("an interrupted Retry preserves the latest unresolved write until exact proof closes exhausted work", async (t) => {
  const entered = Promise.withResolvers<void>();
  const finishCreate = Promise.withResolvers<void>();
  let creates = 0;
  let wrongProof = false;
  const fixture = await bucketProvisioningFixture(undefined, {
    ...bucketProviderFixture().provider,
    async create() {
      if (++creates === 2) {
        entered.resolve();
        await finishCreate.promise;
      }
      throw Error("Synthetic create response lost");
    },
    async inspect(_target, dispatch) {
      return {
        kind: "create-cannot-complete",
        dispatch: wrongProof ? "unrelated" : dispatch,
      };
    },
  });
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  const path = `/api/retry/operations/${operation}`;
  fixture.advanceClock(
    Date.parse(approval.executionExpiresAt) - Date.now() - 1000,
  );
  const nearExpiry = await retrySignIn(api);
  fixture.advanceClock(2000);
  const oldAccess = await api.fetch(retryRequest(path, nearExpiry, "POST"));
  assert.equal(oldAccess.status, 200);
  assert.equal((await oldAccess.json()).observedAt, null);

  const getContinuation = async (session: string) =>
    (await api.fetch(retryRequest(`${path}/continuation`, session))).json();
  const reconcile = async (session: string) =>
    (await api.fetch(retryRequest(path, session, "POST"))).json();
  const approveRetry = async (session: string) => {
    const check = await reconcile(session);
    assert.equal(check.result, "safe-write-needed");
    const proposal = await getContinuation(session);
    assert.equal(proposal.stage, "waiting-for-approval");
    const response = await api.fetch(
      retryRequest(
        `${path}/proposals/${proposal.proposal}/approve`,
        session,
        "POST",
      ),
    );
    assert.equal(response.status, 200);
  };

  const session = await retrySignIn(api);
  await approveRetry(session);
  const pending = schedule.fetch(bucketScheduleRequest());
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => assert.fail("Retry did not commit create")),
    ]);
    fixture.advanceClock(21_000);
    const stopped = await getContinuation(session);
    assert.equal(stopped.stage, "needs-attention");
    assert.equal(stopped.reason, "unresolved-prior-write");
    assert.deepEqual(stopped.requests, { spent: 1, unresolved: 1 });
    assert.deepEqual((await detail(api, operation)).unresolved, {
      requests: 0,
      mutations: 0,
    });
    const latest = await (await api.fetch(retryRequest(path, session))).json();
    assert.equal(latest.reason, "unresolved-prior-write");
  } finally {
    finishCreate.resolve();
    await pending;
  }
  wrongProof = true;
  const check = await reconcile(await retrySignIn(api));
  assert.equal(check.reason, "unresolved-prior-write");
  const blocked = await offer(api, "Fixture.OtherBlockedByRetry");
  assert.equal(
    (await api.fetch(ownerRequest(approvalPath, { plan: blocked.approval.id })))
      .status,
    409,
  );
  wrongProof = false;
  await approveRetry(await retrySignIn(api));
  await schedule.fetch(bucketScheduleRequest());
  const exhausted = await retrySignIn(api);
  await reconcile(exhausted);
  const retained = await detail(api, operation);
  assert.equal(retained.outcome, "needs-reconciliation");
  assert.equal(retained.expiresAt, approval.executionExpiresAt);
  assert.deepEqual(retained.budgets.normal, { used: 1, limit: 160 });
  const inventory = await (
    await api.fetch(ownerRequest("/api/inventory"))
  ).json();
  assert.equal(
    inventory.items.some(
      (row: { operation: string }) => row.operation === operation,
    ),
    false,
  );
  const replacement = await offer(api);
  const response = await api.fetch(
    ownerRequest(approvalPath, { plan: replacement.approval.id }),
  );
  assert.equal(response.status, 200);
  assert.notEqual((await response.json()).operation, operation);
});

test("stale Retry results and a different compartment cannot confirm a managed bucket", async (t) => {
  const fake = bucketProviderFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let observations = 0;
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async create(target, configuration, signal, dispatch) {
      await fake.provider.create(target, configuration, signal, dispatch);
      throw Error("Synthetic create response lost");
    },
    async inspect(target, dispatch, signal) {
      observations++;
      const proof = await fake.provider.inspect?.(target, dispatch, signal);
      assert.equal(proof?.kind, "present");
      if (observations === 1) {
        entered.resolve();
        await release.promise;
        return proof;
      }
      return {
        kind: "present",
        observation: { ...proof.observation, instance: "different" },
      };
    },
  });
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  const path = `/api/retry/operations/${operation}`;
  const wrong = fixture.restart({
    storeScope: {
      ...fixtureBucketScope,
      compartment: "ocid1.compartment.oc1..anotherfixture",
    },
  });
  assert.equal(
    (
      await wrong.api.fetch(
        retryRequest(path, await retrySignIn(wrong.api), "POST"),
      )
    ).status,
    404,
  );
  assert.equal(observations, 0);
  const first = await retrySignIn(api);
  const pending = api.fetch(retryRequest(path, first, "POST"));
  await Promise.race([
    entered.promise,
    pending.then(() => assert.fail("Retry did not observe provider")),
  ]);
  assert.equal(
    (await (await api.fetch(retryRequest(path, first, "POST"))).json()).stage,
    "checking-provider",
  );
  fixture.advanceClock(3_000);
  const restarted = fixture.restart();
  const renewed = await retrySignIn(restarted.api);
  const disputed = await (
    await restarted.api.fetch(retryRequest(path, renewed, "POST"))
  ).json();
  assert.equal(disputed.stage, "needs-attention");
  assert.equal(disputed.reason, "ownership-conflict");
  release.resolve();
  assert.deepEqual(await (await pending).json(), disputed);
  assert.equal((await detail(api, operation)).unresolved.mutations, 1);
  const last = await retrySignIn(api);
  assert.deepEqual(
    await (await api.fetch(retryRequest(path, last, "POST"))).json(),
    disputed,
  );
  assert.equal(observations, 2);
  const headroom = await (
    await api.fetch(
      ownerRequest(`${reviewPath}?name=Fixture.MeterAfterLostRead`),
    )
  ).json();
  assert.equal(headroom.requests.uncertain, 3);
  const inventory = await (
    await api.fetch(ownerRequest("/api/inventory"))
  ).json();
  assert.equal(
    inventory.items.find(
      (row: { operation: string }) => row.operation === operation,
    ).presence,
    "uncertain",
  );
});

test("a changed or expired Retry proposal cannot claim the protected cleanup reserve", async (t) => {
  let used = 47_501;
  let creates = 0;
  const fake = bucketProviderFixture();
  const saved = savedBucketReviewFixtureReader();
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await saved.read(name, now);
        const reading = evidence.allowances.monthly?.requests.reading;
        if (reading) reading.used = used;
        return evidence;
      },
    },
    {
      ...fake.provider,
      async create() {
        creates++;
        throw Error("Synthetic create response lost");
      },
      async inspect(_target, dispatch) {
        return { kind: "create-cannot-complete", dispatch };
      },
    },
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  fixture.advanceClock(16 * 60_000);
  const path = `/api/retry/operations/${operation}`;
  const session = await retrySignIn(api);
  await api.fetch(retryRequest(path, session, "POST"));
  const proposal = (
    await (
      await api.fetch(retryRequest(`${path}/continuation`, session))
    ).json()
  ).proposal;
  assert.ok(proposal);
  used = 49_990;
  assert.equal(
    (
      await api.fetch(
        retryRequest(`${path}/proposals/${proposal}/approve`, session, "POST"),
      )
    ).status,
    409,
  );
  const blocked = await (
    await api.fetch(retryRequest(`${path}/continuation`, session))
  ).json();
  assert.equal(blocked.reason, "preparation-changed");
  used = 47_502;
  const renewed = await retrySignIn(api);
  await api.fetch(retryRequest(path, renewed, "POST"));
  const replacement = (
    await (
      await api.fetch(retryRequest(`${path}/continuation`, renewed))
    ).json()
  ).proposal;
  assert.ok(replacement);
  assert.notEqual(replacement, proposal);
  fixture.advanceClock(300_001);
  const latest = await retrySignIn(api);
  assert.equal(
    (
      await api.fetch(
        retryRequest(
          `${path}/proposals/${replacement}/approve`,
          latest,
          "POST",
        ),
      )
    ).status,
    409,
  );
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "idle",
  );
  assert.equal(creates, 1);
  assert.deepEqual((await detail(api, operation)).budgets.cleanup, {
    used: 0,
    limit: 40,
  });
  const fresh = await offer(api);
  const replacementApproval = await api.fetch(
    ownerRequest(approvalPath, { plan: fresh.approval.id }),
  );
  assert.equal(replacementApproval.status, 200);
});

test("exact terminal proof resumes before the original cutoff without a fresh approval", async (t) => {
  const fake = bucketProviderFixture();
  let first = true;
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async create(target, configuration, signal, dispatch) {
      if (first) {
        first = false;
        throw Error("Synthetic create response lost");
      }
      return fake.provider.create(target, configuration, signal, dispatch);
    },
    async inspect(_target, dispatch) {
      return { kind: "create-cannot-complete", dispatch };
    },
  });
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "needs-reconciliation",
  );
  const original = await detail(api, operation);
  const path = `/api/retry/operations/${operation}`;
  const session = await retrySignIn(api);
  await api.fetch(retryRequest(path, session, "POST"));
  const phase = await (
    await api.fetch(retryRequest(`${path}/continuation`, session))
  ).json();
  assert.deepEqual(phase, {
    operation,
    stage: "continuing-provisioning",
    scope: "original-window",
    creationCutoff: original.expiresAt,
    expiresAt: original.expiresAt,
  });
  let refreshStarted = false;
  const raced = fixture.restart({
    async beforeReservation(claim) {
      assert.ok(claim.retry);
      assert.equal(
        (await fixture.nameRefresh().start("owner-retry-pause", "standard"))
          .kind,
        "accepted",
      );
      refreshStarted = true;
    },
  });
  assert.equal(
    (await (await raced.schedule.fetch(bucketScheduleRequest())).json()).phase,
    "idle",
  );
  assert.equal(refreshStarted, true);
  const restarted = fixture.restart();
  assert.equal(
    (await (await restarted.schedule.fetch(bucketScheduleRequest())).json())
      .phase,
    "idle",
  );
  assert.deepEqual(
    await (
      await restarted.api.fetch(retryRequest(`${path}/continuation`, session))
    ).json(),
    phase,
  );
  fixture.advanceClock(10 * 60_000 + 1);

  assert.equal(
    (await (await restarted.schedule.fetch(bucketScheduleRequest())).json())
      .phase,
    "created",
  );
  assert.equal(
    (await (await restarted.schedule.fetch(bucketScheduleRequest())).json())
      .phase,
    "verified",
  );
  const history = await detail(restarted.api, operation);
  assert.equal(history.outcome, original.outcome);
  assert.deepEqual(history.budgets.normal, { used: 4, limit: 160 });
  assert.deepEqual(history.budgets.cleanup, original.budgets.cleanup);
  fixture.advanceClock(16 * 60_000);
  const renewed = await retrySignIn(restarted.api);
  const retained = await (
    await restarted.api.fetch(retryRequest(`${path}/continuation`, renewed))
  ).json();
  assert.equal(retained.stage, "completed");
  assert.equal(retained.scope, "original-window");
});

/** Read the specific operation's retained row through the owner-facing Inventory port. */
async function inventoryFor(
  api: { fetch(request: Request): Promise<Response> },
  operation: string,
) {
  const response = await api.fetch(ownerRequest("/api/inventory"));
  assert.equal(response.status, 200);
  return (await response.json()).items.find(
    (item: { operation: string }) => item.operation === operation,
  );
}

test("Verify bucket refreshes exact retained presence without a History operation", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const approved = await api.fetch(
    ownerRequest(approvalPath, { plan: approval.id }),
  );
  const { operation } = await approved.json();
  assert.equal((await schedule.fetch(bucketScheduleRequest())).status, 200);
  assert.equal((await schedule.fetch(bucketScheduleRequest())).status, 200);
  const original = await inventoryFor(api, operation);
  const before = await offer(api, "Fixture.UsageBeforeVerify");
  const history = await detail(api, operation);
  const list = await (await api.fetch(ownerRequest("/api/history"))).json();
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create", "get"],
  );
  const response = await api.fetch(
    ownerRequest(verifyPath, {
      instance: original.instance,
    }),
  );
  assert.equal(response.status, 200);
  const latest = await inventoryFor(api, operation);
  const after = await offer(api, "Fixture.UsageAfterVerify");
  assert.equal(after.requests.unreported, before.requests.unreported + 1);
  assert.equal(after.requests.reserved, before.requests.reserved);
  assert.deepEqual(await response.json(), {
    kind: "verified-present",
    item: latest,
  });
  assert.equal(latest.presence, "verified-present");
  assert.ok(latest.lastVerifiedAt > original.lastVerifiedAt);
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create", "get", "get"],
  );
  assert.deepEqual(await detail(api, operation), history);
  assert.deepEqual(
    await (await api.fetch(ownerRequest("/api/history"))).json(),
    list,
  );
});

test("Verify bucket admits one authorized dispatch and preserves dated presence after ambiguous evidence", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  await schedule.fetch(bucketScheduleRequest());
  const original = await inventoryFor(api, operation);
  assert.equal(original.canVerify, true);

  const unauthorized = ownerRequest(verifyPath, {
    instance: original.instance,
  });
  unauthorized.headers.delete("authorization");
  assert.equal((await api.fetch(unauthorized)).status, 401);
  const hostile = ownerRequest(verifyPath, { instance: original.instance });
  hostile.headers.set("sec-fetch-site", "cross-site");
  assert.equal((await api.fetch(hostile)).status, 403);
  assert.equal(
    (await api.fetch(ownerRequest(verifyPath, { instance: bucketName })))
      .status,
    400,
  );
  assert.equal(
    (
      await api.fetch(
        ownerRequest(verifyPath, {
          instance: "10000000-0000-4000-8000-000000000021",
        }),
      )
    ).status,
    409,
  );
  const wrongScope = fixture.restart({
    storeScope: {
      ...fixtureBucketScope,
      compartment: "ocid1.compartment.oc1..wrongfixture",
    },
  });
  assert.equal(
    (await inventoryFor(wrongScope.api, operation)).canVerify,
    undefined,
  );
  assert.equal(
    (
      await wrongScope.api.fetch(
        ownerRequest(verifyPath, { instance: original.instance }),
      )
    ).status,
    409,
  );
  const reader = fixture.restart({ writeAsReader: true });
  assert.equal(
    (
      await reader.api.fetch(
        ownerRequest(verifyPath, { instance: original.instance }),
      )
    ).status,
    503,
  );
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create", "get"],
  );

  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<BucketVerificationObservation>();
  let calls = 0;
  const observed = fixture.restart({
    async observeVerification() {
      calls++;
      started.resolve();
      return reply.promise;
    },
  });
  const pending = observed.api.fetch(
    ownerRequest(verifyPath, { instance: original.instance }),
  );
  await started.promise;
  assert.equal(
    (
      await observed.api.fetch(
        ownerRequest(verifyPath, { instance: original.instance }),
      )
    ).status,
    409,
  );
  assert.deepEqual(await inventoryFor(observed.api, operation), original);
  reply.resolve({ kind: "not-found" });
  const uncertain = await inventoryForAfter(await pending);
  assert.equal(uncertain.item.presence, "uncertain");
  assert.equal(uncertain.item.lastVerifiedAt, original.lastVerifiedAt);
  assert.equal(uncertain.item.uncertainty, "verification-inconclusive");
  assert.equal(
    (
      await observed.api.fetch(
        ownerRequest(verifyPath, { instance: original.instance }),
      )
    ).status,
    409,
  );
  assert.equal(calls, 1);
  assert.deepEqual(await inventoryFor(api, operation), uncertain.item);

  const actual = fake.observations.get(bucketName);
  assert.ok(actual);
  for (const { qualifier, reason } of [
    {
      qualifier: { coverage: "incomplete" },
      reason: "verification-inconclusive",
    },
    {
      qualifier: { authority: "unverified" },
      reason: "verification-inconclusive",
    },
    {
      qualifier: {
        observation: {
          ...actual,
          compartment: "ocid1.compartment.oc1..differentfixture",
        },
      },
      reason: "verification-mismatch",
    },
    {
      qualifier: { observation: { ...actual, instance: operation } },
      reason: "verification-mismatch",
    },
    {
      qualifier: { observation: { ...actual, id: `${actual.id}-different` } },
      reason: "verification-mismatch",
    },
    {
      qualifier: { observedAt: original.lastVerifiedAt },
      reason: "verification-stale",
    },
  ] as const) {
    fixture.advanceClock(6000);
    const changed = fixture.restart({
      async observeVerification() {
        return {
          kind: "present",
          authority: "authoritative",
          coverage: "complete",
          observedAt: new Date(fixture.now()).toISOString(),
          observation: actual,
          ...qualifier,
        };
      },
    });
    const result = await inventoryForAfter(
      await changed.api.fetch(
        ownerRequest(verifyPath, { instance: original.instance }),
      ),
    );
    assert.equal(result.reason, reason);
    assert.equal(result.item.lastVerifiedAt, original.lastVerifiedAt);
    assert.equal(result.item.instance, original.instance);
  }
});

/** Decode a successful action invocation whose evidence may still leave presence uncertain. */
async function inventoryForAfter(response: Response) {
  assert.equal(response.status, 200);
  return response.json();
}

test("Verify bucket fences newer presence and trusted removal across a same-name replacement", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  t.after(() => fixture.close());
  const { api, schedule, recordRemoval } = fixture.restart();

  /** Complete one managed provisioning operation, with its formerly active slot released. */
  async function provision() {
    const { approval } = await offer(api);
    const { operation } = await (
      await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
    ).json();
    await schedule.fetch(bucketScheduleRequest());
    await schedule.fetch(bucketScheduleRequest());
    return { operation, row: await inventoryFor(api, operation) };
  }

  const original = await provision();
  const ownership = fake.observations.get(bucketName);
  assert.ok(ownership);
  const action = () =>
    ownerRequest(verifyPath, { instance: original.row.instance });
  const entered = Promise.withResolvers<void>();
  const late = Promise.withResolvers<BucketVerificationObservation>();
  const first = fixture.restart({
    async observeVerification() {
      entered.resolve();
      return late.promise;
    },
  });
  const earlier = first.api.fetch(action());
  await entered.promise;
  fixture.advanceClock(6000);
  const latest = await inventoryForAfter(await api.fetch(action()));
  assert.equal(latest.kind, "verified-present");
  late.resolve({
    kind: "present",
    authority: "authoritative",
    coverage: "complete",
    observation: ownership,
    observedAt: new Date(fixture.now()).toISOString(),
  });
  const expired = await inventoryForAfter(await earlier);
  assert.equal(expired.kind, "uncertain");
  assert.equal(expired.reason, "verification-unavailable");
  assert.deepEqual(expired.item, latest.item);
  assert.deepEqual(await inventoryFor(api, original.operation), latest.item);

  const exact = {
    target: ownership,
    providerId: ownership.id,
    observedAt: latest.item.lastVerifiedAt,
    presence: "verified-absent" as const,
  };
  assert.equal(
    await recordRemoval({ ...exact, observedAt: original.row.lastVerifiedAt }),
    false,
  );
  assert.equal(
    await recordRemoval({
      ...exact,
      target: { ...ownership, namespace: "WrongNamespace" },
    }),
    false,
  );
  fixture.advanceClock(6000);
  const removing = Promise.withResolvers<void>();
  const afterRemoval = Promise.withResolvers<BucketVerificationObservation>();
  const stillInFlight = fixture.restart({
    async observeVerification() {
      removing.resolve();
      return afterRemoval.promise;
    },
  });
  const unfinished = stillInFlight.api.fetch(action());
  await removing.promise;
  const receipt = {
    ...exact,
    observedAt: new Date(fixture.now()).toISOString(),
  };
  assert.equal(await recordRemoval(receipt), true);
  assert.equal(await inventoryFor(api, original.operation), undefined);
  fake.observations.delete(bucketName);
  const replacement = await provision();
  assert.notEqual(replacement.row.instance, original.row.instance);
  afterRemoval.resolve({
    kind: "present",
    authority: "authoritative",
    coverage: "complete",
    observation: ownership,
    observedAt: new Date(fixture.now()).toISOString(),
  });
  assert.equal((await unfinished).status, 409);
  assert.equal(await recordRemoval(receipt), false);
  assert.equal((await api.fetch(action())).status, 409);
  assert.equal(await inventoryFor(api, original.operation), undefined);
  assert.deepEqual(
    await inventoryFor(api, replacement.operation),
    replacement.row,
  );
});

test("Verify resolves lost create before exact removal and same-name approval while retaining possible charges", async (t) => {
  const fake = bucketProviderFixture();
  let loseReply = true;
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async create(target, configuration, signal, dispatch) {
      const observation = await fake.provider.create(
        target,
        configuration,
        signal,
        dispatch,
      );
      if (loseReply) throw Error("Synthetic create reply was lost");
      return observation;
    },
  });
  t.after(() => fixture.close());
  const { api, schedule, recordRemoval } = fixture.restart();
  const initial = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: initial.approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  const original = await inventoryFor(api, operation);
  const originalHistory = await detail(api, operation);
  assert.deepEqual(originalHistory.unresolved, { requests: 1, mutations: 1 });
  const before = await offer(api, "Fixture.OtherBefore");
  assert.equal(before.requests.uncertain, initial.requests.uncertain + 1);
  assert.equal(before.requests.reserved, initial.requests.reserved + 199);

  const verified = await inventoryForAfter(
    await api.fetch(ownerRequest(verifyPath, { instance: original.instance })),
  );
  assert.equal(verified.item.presence, "verified-present");
  assert.deepEqual(await detail(api, operation), {
    ...originalHistory,
    unresolved: { requests: 0, mutations: 0 },
    bucketVerifiedAt: verified.item.lastVerifiedAt,
  });
  const calls = fake.calls.length;
  const session = await retrySignIn(api);
  const retry = await api.fetch(
    retryRequest(`/api/retry/operations/${operation}`, session, "POST"),
  );
  assert.equal(retry.status, 200);
  const saved = await retry.json();
  assert.equal(saved.stage, "completed");
  assert.equal(saved.result, "owned-instance");
  assert.equal(saved.observedAt, verified.item.lastVerifiedAt);
  assert.equal(fake.calls.length, calls);
  const after = await offer(api, "Fixture.OtherAfter");
  assert.equal(after.requests.uncertain, before.requests.uncertain);
  assert.equal(after.requests.reserved, initial.requests.reserved + 40);

  const owned = fake.observations.get(bucketName);
  assert.ok(owned);
  fixture.advanceClock(6000);
  assert.equal(
    await recordRemoval({
      target: owned,
      providerId: owned.id,
      observedAt: new Date(fixture.now()).toISOString(),
      presence: "verified-absent",
    }),
    true,
  );
  fake.observations.delete(bucketName);
  loseReply = false;
  const replacement = await offer(api);
  assert.equal(replacement.requests.uncertain, before.requests.uncertain);
  assert.equal(replacement.requests.reserved, initial.requests.reserved);
  const approved = await api.fetch(
    ownerRequest(approvalPath, { plan: replacement.approval.id }),
  );
  assert.equal(approved.status, 200);
  const successor = (await approved.json()).operation;
  await schedule.fetch(bucketScheduleRequest());
  await schedule.fetch(bucketScheduleRequest());
  assert.notEqual(
    (await inventoryFor(api, successor)).instance,
    original.instance,
  );
  assert.equal(await inventoryFor(api, operation), undefined);
});

test("Verify admits only a normal request beyond existing holds and keeps the saved projection on refusal", async (t) => {
  const fake = bucketProviderFixture();
  let requestUsage: number | null | undefined;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        if (requestUsage === undefined) return evidence;
        const monthly = evidence.allowances.monthly;
        assert.ok(monthly?.requests.reading);
        return {
          ...evidence,
          bucket: null,
          allowances: {
            ...evidence.allowances,
            gap: "storage-coverage-unverified",
            reading: null,
            monthly: {
              ...monthly,
              requests:
                requestUsage === null
                  ? { gap: "usage-coverage-unverified", reading: null }
                  : {
                      gap: null,
                      reading: {
                        ...monthly.requests.reading,
                        used: requestUsage,
                      },
                    },
            },
          },
        };
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const { operation } = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  await schedule.fetch(bucketScheduleRequest());

  const original = await inventoryFor(api, operation);
  const verify = () =>
    api.fetch(ownerRequest(verifyPath, { instance: original.instance }));
  const calls = fake.calls.length;
  // 9 external requests, 2 provisioning requests and 40 held for this bucket's cleanup.
  for (const insufficient of [49_949, null]) {
    requestUsage = insufficient;
    assert.equal((await verify()).status, 409);
    assert.deepEqual(await inventoryFor(api, operation), original);
    assert.equal(fake.calls.length, calls);
  }

  requestUsage = 49_948;
  const result = await inventoryForAfter(await verify());
  assert.equal(result.kind, "verified-present");
  assert.equal(fake.calls.length, calls + 1);
  fixture.advanceClock(6000);
  assert.equal((await verify()).status, 409);
  assert.deepEqual(await inventoryFor(api, operation), result.item);
  assert.equal(fake.calls.length, calls + 1);
});

test("an owner can separately approve exact bucket teardown without current shared headroom", async (t) => {
  let canProvision = true;
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        return canProvision ? evidence : { ...evidence, allowances: null };
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const created = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  await schedule.fetch(bucketScheduleRequest());
  assert.equal((await detail(api, created.operation)).outcome, "succeeded");
  const target = fake.calls[0]?.target;
  assert.ok(target);
  canProvision = false;

  const teardownReview = "/api/inventory/teardown-review";
  const teardownApproval = "/api/inventory/teardown-approval";
  const review = await api.fetch(
    ownerRequest(teardownReview, { instance: target.instance }),
  );
  assert.equal(review.status, 200);
  const plan = await review.json();
  assert.equal(plan.instance, target.instance);
  assert.equal(plan.provisioning, created.operation);
  assert.equal(plan.name, bucketName);
  assert.equal(plan.namespace, target.namespace);
  assert.equal(plan.region, target.region);
  assert.equal(plan.requestLimit, 7);
  assert.equal(plan.cleanupRemaining, 40);
  assert.ok(Date.parse(plan.reviewedAt) < Date.parse(plan.approvalExpiresAt));
  assert.ok(
    Date.parse(plan.approvalExpiresAt) < Date.parse(plan.executionExpiresAt),
  );
  assert.equal(fake.calls.length, 2);
  assert.equal(
    (
      await api.fetch(
        ownerRequest(teardownApproval, {
          plan: plan.id,
          instance: target.instance,
        }),
      )
    ).status,
    400,
  );
  const crossOrigin = ownerRequest(teardownApproval, { plan: plan.id });
  crossOrigin.headers.set("origin", "https://another-origin.invalid");
  assert.equal((await api.fetch(crossOrigin)).status, 403);
  const reloaded = fixture.restart().api;
  const approvals = await Promise.all([
    api.fetch(ownerRequest(teardownApproval, { plan: plan.id })),
    reloaded.fetch(ownerRequest(teardownApproval, { plan: plan.id })),
  ]);
  assert.deepEqual(
    approvals.map(({ status }) => status),
    [200, 200],
  );
  const receipt = await approvals[0]?.json();
  assert.deepEqual(await approvals[1]?.json(), receipt);
  assert.notEqual(receipt.operation, created.operation);
  const history = await detail(reloaded, receipt.operation);
  assert.equal(history.kind, "bucket-teardown");
  assert.equal(history.outcome, "active");
  assert.equal(history.teardown.provisioning, created.operation);
  assert.equal(history.teardown.instance, target.instance);
  assert.deepEqual(history.budgets.cleanup, { used: 0, limit: 7 });
  assert.deepEqual((await detail(api, created.operation)).budgets.cleanup, {
    used: 0,
    limit: 40,
  });
});

/** Provision and separately approve one instance through the ordinary owner and schedule routes. */
async function approveTeardown(
  workflow: ReturnType<
    Awaited<ReturnType<typeof bucketProvisioningFixture>>["restart"]
  >,
) {
  const { api, schedule } = workflow;
  const { approval } = await offer(api);
  const created = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  for (const phase of ["created", "verified"]) {
    assert.deepEqual(
      await (await schedule.fetch(bucketScheduleRequest())).json(),
      { phase },
    );
  }
  const row = (
    await (await api.fetch(ownerRequest("/api/inventory"))).json()
  ).items.find(
    (item: { operation: string }) => item.operation === created.operation,
  );
  assert.ok(row);
  const review = await api.fetch(
    ownerRequest("/api/inventory/teardown-review", { instance: row.instance }),
  );
  assert.equal(review.status, 200);
  const plan = await review.json();
  const response = await api.fetch(
    ownerRequest("/api/inventory/teardown-approval", { plan: plan.id }),
  );
  assert.equal(response.status, 200);
  const receipt = await response.json();
  return { row, plan, operation: receipt.operation };
}

test("a restarted schedule removes only the checked revision and retains exact dated History after verified absence", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async teardown(step, ...args) {
      const observation = await fake.provider.teardown(step, ...args);
      if (step === "absence") fixture.advanceClock(15_000);
      return observation;
    },
  });
  t.after(() => fixture.close());
  const { row, operation } = await approveTeardown(fixture.restart());
  const refresh = fixture.nameRefresh();
  assert.equal(
    (await refresh.start("before-teardown-settlement", "standard")).kind,
    "accepted",
  );
  fixture.advanceClock(590_000);
  const { api, schedule } = fixture.restart();
  const delivery = bucketScheduleRequest();
  const duplicate = delivery.clone();
  const results = await Promise.all([
    schedule.fetch(delivery),
    schedule.fetch(duplicate),
  ]);
  assert.deepEqual(
    (
      await Promise.all(
        results.map(async (response) => (await response.json()).phase),
      )
    ).sort(),
    ["idle", "removed"],
  );
  fixture.advanceClock(-605_000);
  assert.equal((await refresh.status()).attempt?.gap, "expired");
  fixture.advanceClock(605_000);
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    [
      "create",
      "get",
      "identity",
      "objects",
      "versions",
      "uploads",
      "revision",
      "delete",
      "absence",
    ],
  );
  assert.ok(fake.calls.every(({ target }) => target.instance === row.instance));
  assert.equal(fake.observations.has(bucketName), false);
  const inventory = await (
    await api.fetch(ownerRequest("/api/inventory"))
  ).json();
  assert.ok(
    !inventory.items.some(
      (item: { instance: string }) => item.instance === row.instance,
    ),
  );
  const record = await detail(api, operation);
  assert.equal(record.kind, "bucket-teardown");
  assert.equal(record.outcome, "succeeded");
  assert.equal(record.verdict, "partial");
  assert.equal(record.teardown.state, "removed");
  assert.ok(
    Date.parse(record.teardown.removedAt) >= Date.parse(record.startedAt),
  );
  assert.deepEqual(record.budgets.cleanup, { used: 7, limit: 7 });
  const receipts = await fixture.teardownReceipts(operation);
  assert.deepEqual(
    receipts.map(({ step, provider_receipt }) => [
      step,
      provider_receipt.status,
      provider_receipt.requestId,
    ]),
    [
      [5, 204, `synthetic/delete/${row.instance}`],
      [6, 200, `synthetic/list/${row.instance}`],
    ],
  );
  assert.ok(
    receipts.every(({ provider_receipt }) =>
      Number.isFinite(Date.parse(provider_receipt.observedAt)),
    ),
  );
  assert.equal(JSON.stringify(record).includes("synthetic/delete/"), false);
  const original = await detail(api, row.operation);
  assert.deepEqual(original.budgets.cleanup, { used: 7, limit: 40 });
  assert.equal(original.outcome, "succeeded");
  const replacement = await offer(api);
  const receipt = await (
    await api.fetch(
      ownerRequest(approvalPath, { plan: replacement.approval.id }),
    )
  ).json();
  assert.notEqual(receipt.operation, row.operation);
  assert.deepEqual(
    await (await schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "created" },
  );
  assert.notEqual(fake.calls.at(-1)?.target.instance, row.instance);
});

test("a retained version blocks deletion and invalidates an offer reviewed before the blocker", async (t) => {
  const fake = bucketProviderFixture();
  let blocked = true;
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async teardown(step, ...args) {
      const response = await fake.provider.teardown(step, ...args);
      return blocked && step === "versions" ? { kind: "nonempty" } : response;
    },
  });
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const { approval } = await offer(api);
  const created = await (
    await api.fetch(ownerRequest(approvalPath, { plan: approval.id }))
  ).json();
  await schedule.fetch(bucketScheduleRequest());
  await schedule.fetch(bucketScheduleRequest());
  const target = fake.calls[0]?.target;
  assert.ok(target);
  const review = () =>
    api.fetch(
      ownerRequest("/api/inventory/teardown-review", {
        instance: target.instance,
      }),
    );
  const approvalFor = (plan: string) =>
    api.fetch(ownerRequest("/api/inventory/teardown-approval", { plan }));
  const current = await (await review()).json();
  const stale = await (await review()).json();
  const receipt = await (await approvalFor(current.id)).json();
  assert.deepEqual(
    await (await schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "versions-present" },
  );
  assert.equal(fake.observations.has(bucketName), true);
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create", "get", "identity", "objects", "versions"],
  );
  assert.equal((await detail(api, receipt.operation)).outcome, "failed");
  assert.equal((await detail(api, created.operation)).budgets.cleanup.used, 3);
  blocked = false;
  assert.equal((await approvalFor(stale.id)).status, 409);
  const fresh = await (await review()).json();
  assert.equal(fresh.cleanupRemaining, 37);
  assert.equal((await approvalFor(fresh.id)).status, 200);
  assert.deepEqual(
    await (await schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "removed" },
  );
});

/** Represent the two retained authenticated responses from the synthetic owner procedure. */
function ownerTeardownReceipt(
  operation: string,
  target: OwnerTeardownEvidence["target"],
  providerId: string,
  revision: string,
  acknowledgedAt: string,
  observedAt: string,
): OwnerTeardownEvidence {
  return {
    target,
    providerId,
    observedAt,
    presence: "verified-absent",
    teardown: operation,
    deletion: {
      kind: "conditional-delete",
      revision,
      status: 204,
      requestId: "synthetic/delete/response",
      acknowledgedAt,
    },
    absence: {
      kind: "complete-authenticated-listing",
      scope: target,
      status: 200,
      requestId: "synthetic/list/response",
    },
  };
}

test("a lost DELETE response holds the tenancy and exact Inventory row until trusted owner removal evidence", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async teardown(step, ...args) {
      const response = await fake.provider.teardown(step, ...args);
      if (step === "delete") throw Error("Synthetic response loss");
      return response;
    },
  });
  t.after(() => fixture.close());
  const { row, operation } = await approveTeardown(fixture.restart());
  const { api, schedule, recordRemoval, recordOwnerTeardownEvidence } =
    fixture.restart();
  assert.deepEqual(
    await (await schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "removal-unconfirmed" },
  );
  assert.deepEqual(
    await (await schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "idle" },
  );
  assert.equal(
    fake.calls.filter(({ action }) => action === "delete").length,
    1,
  );
  assert.equal(
    fake.calls.filter(({ action }) => action === "absence").length,
    0,
  );
  const unresolved = await detail(api, operation);
  assert.deepEqual(unresolved.unresolved, { requests: 1, mutations: 1 });
  assert.equal(unresolved.outcome, "needs-reconciliation");
  const current = (
    await (await api.fetch(ownerRequest("/api/inventory"))).json()
  ).items.find((item: { instance: string }) => item.instance === row.instance);
  assert.equal(current.presence, "uncertain");
  assert.equal(current.uncertainty, "delete-unresolved");
  assert.equal(current.teardown.operation, operation);
  assert.equal(
    (
      await api.fetch(
        ownerRequest("/api/inventory/teardown-review", {
          instance: row.instance,
        }),
      )
    ).status,
    409,
  );
  const competing = await offer(api, "Fixture.DuringDeletion");
  assert.equal(
    (
      await api.fetch(
        ownerRequest(approvalPath, { plan: competing.approval.id }),
      )
    ).status,
    409,
  );

  const target = fake.calls[0]?.target;
  assert.ok(target);
  const providerId = `ocid1.bucket.oc1.eu-frankfurt-1.${target.instance}`;
  const observedAt = new Date(fixture.now()).toISOString();
  assert.equal(
    await recordRemoval({
      target: { ...target, instance: operation },
      providerId,
      observedAt,
      presence: "verified-absent",
    }),
    false,
  );
  const unchecked = {
    target,
    providerId,
    observedAt,
    presence: "verified-absent",
  } as const;
  assert.equal(await recordRemoval(unchecked), false);
  assert.equal(await recordOwnerTeardownEvidence(unchecked), "rejected");
  assert.equal(await recordOwnerTeardownEvidence(null), "rejected");
  const receipt = ownerTeardownReceipt(
    operation,
    target,
    providerId,
    "fixture-revision",
    observedAt,
    observedAt,
  );
  for (const invalid of [
    { ...receipt, teardown: row.instance },
    { ...receipt, deletion: { ...receipt.deletion, revision: "*" } },
    { ...receipt, deletion: { ...receipt.deletion, status: 404 } },
    { ...receipt, absence: { ...receipt.absence, kind: "incomplete-listing" } },
    {
      ...receipt,
      absence: {
        ...receipt.absence,
        scope: { ...target, namespace: "different" },
      },
    },
    { ...receipt, observedAt: "2026-11-28T00:00:00.000Z" },
  ]) {
    assert.equal(await recordOwnerTeardownEvidence(invalid), "rejected");
  }
  for (const sql of [
    "UPDATE berth_bucket.teardown SET state = 'removed'",
    "UPDATE berth_bucket.teardown SET lease = NULL, lease_until = NULL",
    "UPDATE berth_bucket.teardown_request SET charged_at = clock_timestamp()",
    "INSERT INTO berth_bucket.teardown_request (step) VALUES (5)",
  ])
    await assert.rejects(fixture.tryIndependentWrite(sql), { code: "42501" });
  assert.deepEqual(await detail(api, operation), unresolved);
  assert.equal(await recordOwnerTeardownEvidence(receipt), "recorded");
  assert.equal(await recordOwnerTeardownEvidence(receipt), "already-recorded");
  assert.equal(
    await recordOwnerTeardownEvidence({
      ...receipt,
      deletion: { ...receipt.deletion, revision: "conflicting-revision" },
    }),
    "rejected",
  );
  const retained = await detail(api, operation);
  assert.equal(retained.outcome, "needs-reconciliation");
  assert.equal(retained.teardown.ownerRemovedAt, observedAt);
  assert.equal(
    (await (await api.fetch(ownerRequest("/api/inventory"))).json()).items.some(
      (item: { instance: string }) => item.instance === row.instance,
    ),
    false,
  );
  assert.equal(
    (
      await api.fetch(
        ownerRequest(approvalPath, { plan: competing.approval.id }),
      )
    ).status,
    200,
  );
});

test("teardown leaves the verified bucket untouched for each content or preflight blocker", async (t) => {
  for (const [step, kind, expected] of [
    ["objects", "nonempty", "objects-present"],
    ["uploads", "nonempty", "uploads-present"],
    ["objects", "incomplete", "inspection-inconclusive"],
    ["versions", "incomplete", "inspection-inconclusive"],
    ["uploads", "incomplete", "inspection-inconclusive"],
    ["identity", "changed", "identity-changed"],
  ] as const) {
    await t.test(`${step} ${kind}`, async () => {
      const fake = bucketProviderFixture();
      const fixture = await bucketProvisioningFixture(undefined, {
        ...fake.provider,
        async teardown(action, ...args) {
          const response = await fake.provider.teardown(action, ...args);
          return action === step ? { kind } : response;
        },
      });
      try {
        const workflow = fixture.restart();
        const { row, operation } = await approveTeardown(workflow);
        assert.deepEqual(
          await (await workflow.schedule.fetch(bucketScheduleRequest())).json(),
          { phase: expected },
        );
        const history = await detail(workflow.api, operation);
        assert.equal(history.teardown.state, expected);
        assert.equal(history.outcome, "failed");
        assert.equal(fake.observations.get(bucketName)?.instance, row.instance);
        assert.equal(
          fake.calls.some(({ action }) => action === "delete"),
          false,
        );
      } finally {
        await fixture.close();
      }
    });
  }
});

test("post-check changes and incomplete absence cannot clear an unverified bucket", async (t) => {
  for (const [changed, expected] of [
    ["revision", "identity-changed"],
    ["precondition", "identity-changed"],
    ["delete", "provider-rejected"],
    ["absence", "removal-unconfirmed"],
    ["wrong-absence", "removal-unconfirmed"],
  ] as const) {
    await t.test(changed, async () => {
      const fake = bucketProviderFixture();
      const fixture = await bucketProvisioningFixture(undefined, {
        ...fake.provider,
        async teardown(action, ...args) {
          if (action === "revision" && changed === "revision") {
            fake.revisions.set(bucketName, "changed-after-listing");
          }
          if (action === "delete" && changed === "precondition") {
            fake.revisions.set(bucketName, "changed-after-final-read");
          }
          if (action === "delete" && changed === "delete") {
            return { kind: "rejected" };
          }
          const response = await fake.provider.teardown(action, ...args);
          if (action === "absence" && changed === "absence")
            return { kind: "incomplete" };
          if (response.kind === "absent" && changed === "wrong-absence") {
            return {
              ...response,
              providerId: "ocid1.bucket.oc1.fixture.wrong_identity",
            };
          }
          return response;
        },
      });
      try {
        const workflow = fixture.restart();
        const { row, operation } = await approveTeardown(workflow);
        assert.deepEqual(
          await (await workflow.schedule.fetch(bucketScheduleRequest())).json(),
          { phase: expected },
        );
        const record = await detail(workflow.api, operation);
        assert.equal(record.teardown.state, expected);
        const inventory = await (
          await workflow.api.fetch(ownerRequest("/api/inventory"))
        ).json();
        assert.ok(
          inventory.items.some(
            (item: { instance: string }) => item.instance === row.instance,
          ),
        );
        assert.equal(
          fake.observations.has(bucketName),
          changed === "revision" ||
            changed === "delete" ||
            changed === "precondition",
        );
      } finally {
        await fixture.close();
      }
    });
  }
});

test("a restarted schedule fences in-flight teardown responses after the short lease expires", async (t) => {
  for (const step of ["delete", "absence"] as const) {
    await t.test(step, async () => {
      const leaseMs = 750;
      const sent = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const fake = bucketProviderFixture();
      const sends: string[] = [];
      const fixture = await bucketProvisioningFixture(
        undefined,
        {
          ...fake.provider,
          async teardown(action, ...args) {
            sends.push(action);
            if (action === step) {
              sent.resolve();
              await release.promise;
            }
            return fake.provider.teardown(action, ...args);
          },
        },
        leaseMs,
      );
      try {
        const first = fixture.restart();
        const { row, operation } = await approveTeardown(first);
        const owned = fake.observations.get(bucketName);
        assert.ok(owned);

        let retained: Awaited<ReturnType<typeof detail>>;
        const pending = first.schedule.fetch(bucketScheduleRequest());
        try {
          await Promise.race([
            sent.promise,
            pending.then(() =>
              assert.fail("Expected a committed provider send"),
            ),
          ]);
          const restarted = fixture.restart();
          assert.equal(
            (await detail(restarted.api, operation)).outcome,
            "active",
          );
          fixture.advanceClock(leaseMs + 100);
          assert.deepEqual(
            await (
              await restarted.schedule.fetch(bucketScheduleRequest())
            ).json(),
            { phase: "idle" },
          );
          retained = await detail(restarted.api, operation);
          assert.equal(retained.outcome, "needs-reconciliation");
          assert.equal(retained.teardown.state, "removal-unconfirmed");
          assert.deepEqual(retained.budgets.cleanup, {
            used: step === "delete" ? 6 : 7,
            limit: 7,
          });
          assert.deepEqual(retained.unresolved, {
            requests: 1,
            mutations: step === "delete" ? 1 : 0,
          });
          assert.equal(
            (await inventoryFor(restarted.api, row.operation))?.uncertainty,
            "delete-unresolved",
          );
        } finally {
          release.resolve();
          assert.deepEqual(await (await pending).json(), {
            phase: "removal-unconfirmed",
          });
        }

        const restarted = fixture.restart();
        assert.equal(fake.observations.has(bucketName), false);
        assert.deepEqual(
          await (
            await restarted.schedule.fetch(bucketScheduleRequest())
          ).json(),
          { phase: "idle" },
        );
        assert.equal(sends.filter((action) => action === "delete").length, 1);
        assert.equal(
          sends.filter((action) => action === "absence").length,
          step === "absence" ? 1 : 0,
        );
        assert.deepEqual(
          (await fixture.teardownReceipts(operation)).map(({ step }) => step),
          step === "delete" ? [] : [5],
        );
        assert.deepEqual(await detail(restarted.api, operation), retained);
        assert.equal(
          (await inventoryFor(restarted.api, row.operation))?.uncertainty,
          "delete-unresolved",
        );

        const revision = `revision-${owned.instance}`;
        const acknowledgment = new Date(fixture.now()).toISOString();
        const proof = await fake.provider.teardown(
          "absence",
          owned,
          owned.id,
          revision,
          AbortSignal.timeout(1000),
        );
        assert.equal(proof.kind, "absent");
        const observedAt = new Date(fixture.now()).toISOString();
        assert.equal(
          await restarted.recordOwnerTeardownEvidence(
            ownerTeardownReceipt(
              operation,
              owned,
              owned.id,
              revision,
              acknowledgment,
              observedAt,
            ),
          ),
          "recorded",
        );
        const resolved = await detail(restarted.api, operation);
        assert.equal(resolved.teardown.ownerRemovedAt, observedAt);
        assert.equal(resolved.outcome, retained.outcome);
        assert.deepEqual(resolved.budgets, retained.budgets);
        assert.deepEqual(resolved.unresolved, retained.unresolved);
        assert.equal(
          await inventoryFor(restarted.api, row.operation),
          undefined,
        );
      } finally {
        await fixture.close();
      }
    });
  }
});

test("an expired teardown approval spends no cleanup requests and a fresh review is required", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  t.after(() => fixture.close());
  const workflow = fixture.restart();
  const { row, plan, operation } = await approveTeardown(workflow);
  fixture.advanceClock(
    Date.parse(plan.executionExpiresAt) - fixture.now() + 10,
  );
  assert.deepEqual(
    await (await workflow.schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "idle" },
  );
  const result = await detail(workflow.api, operation);
  assert.equal(result.outcome, "failed");
  assert.equal(result.teardown.state, "expired");
  assert.deepEqual(result.budgets.cleanup, { used: 0, limit: 7 });
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create", "get"],
  );
  const replay = await workflow.api.fetch(
    ownerRequest("/api/inventory/teardown-approval", { plan: plan.id }),
  );
  assert.deepEqual(await replay.json(), { kind: "approved", operation });
  const fresh = await workflow.api.fetch(
    ownerRequest("/api/inventory/teardown-review", { instance: row.instance }),
  );
  assert.equal(fresh.status, 200);
  assert.notEqual((await fresh.json()).id, plan.id);
});

test("hosted teardown charges only the target's protected cleanup reserve when shared requests are exhausted", async (t) => {
  const fake = bucketProviderFixture();
  let exhausted = false;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        const reading = evidence.allowances.monthly?.requests.reading;
        if (reading && exhausted) reading.used = 50_000;
        return evidence;
      },
    },
    {
      ...fake.provider,
      async teardown(step, ...args) {
        if (step === "delete") return { kind: "rejected" };
        return fake.provider.teardown(step, ...args);
      },
    },
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  for (const name of ["Fixture.OtherReserve", bucketName]) {
    const plan = await offer(api, name);
    assert.equal(
      (await api.fetch(ownerRequest(approvalPath, { plan: plan.approval.id })))
        .status,
      200,
    );
    await schedule.fetch(bucketScheduleRequest());
    await schedule.fetch(bucketScheduleRequest());
  }
  const rows: { instance: string; operation: string; displayName: string }[] = (
    await (await api.fetch(ownerRequest("/api/inventory"))).json()
  ).items;
  const target = rows.find(({ displayName }) => displayName === bucketName);
  const other = rows.find(
    ({ displayName }) => displayName === "Fixture.OtherReserve",
  );
  assert.ok(target && other);
  exhausted = true;
  const review = (instance: string) =>
    api.fetch(ownerRequest("/api/inventory/teardown-review", { instance }));
  for (const remaining of [40, 34, 28, 22, 16, 10]) {
    const plan = await review(target.instance);
    assert.equal(plan.status, 200);
    const reviewed = await plan.json();
    assert.equal(reviewed.cleanupRemaining, remaining);
    const approved = await api.fetch(
      ownerRequest("/api/inventory/teardown-approval", { plan: reviewed.id }),
    );
    assert.equal(approved.status, 200);
    const receipt = await approved.json();
    assert.deepEqual(
      await (await schedule.fetch(bucketScheduleRequest())).json(),
      { phase: "provider-rejected" },
    );
    assert.equal(
      (await detail(api, receipt.operation)).teardown.cleanupRemaining,
      remaining - 6,
    );
  }
  assert.equal((await review(target.instance)).status, 409);
  const otherPlan = await review(other.instance);
  assert.equal(otherPlan.status, 200);
  assert.equal((await otherPlan.json()).cleanupRemaining, 40);
  assert.deepEqual((await detail(api, target.operation)).budgets.cleanup, {
    used: 36,
    limit: 40,
  });
  assert.deepEqual((await detail(api, other.operation)).budgets.cleanup, {
    used: 0,
    limit: 40,
  });
});

test("independent owner access can conditionally remove the same instance when hosted checks cannot finish", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async teardown(step, ...args) {
      if (step === "objects") return { kind: "incomplete" };
      return fake.provider.teardown(step, ...args);
    },
  });
  t.after(() => fixture.close());
  const workflow = fixture.restart();
  const { row, operation } = await approveTeardown(workflow);
  assert.deepEqual(
    await (await workflow.schedule.fetch(bucketScheduleRequest())).json(),
    { phase: "inspection-inconclusive" },
  );
  const before = await detail(workflow.api, operation);
  assert.equal(before.outcome, "failed");
  assert.equal(before.teardown.state, "inspection-inconclusive");
  assert.equal(before.teardown.ownerRemovedAt, undefined);
  assert.deepEqual(before.budgets.cleanup, { used: 2, limit: 7 });
  assert.deepEqual(
    fake.calls.map(({ action }) => action),
    ["create", "get", "identity"],
  );
  const retained = await inventoryFor(workflow.api, row.operation);
  assert.equal(retained?.instance, row.instance);
  assert.equal(retained?.presence, "verified-present");

  const target = fake.calls[0]?.target;
  const saved = fake.observations.get(bucketName);
  assert.ok(target && saved);
  const signal = AbortSignal.timeout(1000);
  const peek = await fake.provider.teardown(
    "identity",
    target,
    saved.id,
    null,
    signal,
  );
  assert.equal(peek.kind, "identified");
  assert.deepEqual(peek.bucket, saved);
  assert.equal(peek.bucket.instance, row.instance);
  assert.equal(peek.bucket.name, row.displayName);
  for (const step of ["objects", "versions", "uploads"] as const) {
    assert.deepEqual(
      await fake.provider.teardown(
        step,
        target,
        saved.id,
        peek.revision,
        signal,
      ),
      { kind: "empty" },
    );
  }
  assert.deepEqual(
    await fake.provider.teardown(
      "revision",
      target,
      saved.id,
      peek.revision,
      signal,
    ),
    peek,
  );
  const deletion = await fake.provider.teardown(
    "delete",
    target,
    saved.id,
    peek.revision,
    signal,
  );
  assert.equal(deletion.kind, "deleted");
  const proof = await fake.provider.teardown(
    "absence",
    target,
    saved.id,
    peek.revision,
    signal,
  );
  assert.equal(proof.kind, "absent");
  const receipt = {
    target: proof.target,
    providerId: proof.providerId,
    observedAt: proof.receipt.observedAt,
    presence: "verified-absent",
    teardown: operation,
    deletion: {
      kind: "conditional-delete",
      revision: proof.revision,
      status: deletion.receipt.status,
      requestId: deletion.receipt.requestId,
      acknowledgedAt: deletion.receipt.observedAt,
    },
    absence: {
      kind: "complete-authenticated-listing",
      scope: proof.target,
      status: proof.receipt.status,
      requestId: proof.receipt.requestId,
    },
  };
  const ownerIntake = fixture.independentOwnerIntake();
  const providerCalls = fake.calls.length;
  assert.equal(
    await ownerIntake({
      ...receipt,
      target: { ...proof.target, namespace: "differentFixtureNamespace" },
    }),
    "rejected",
  );
  assert.equal(await ownerIntake(receipt), "recorded");
  assert.equal(await ownerIntake(receipt), "already-recorded");
  assert.equal(fake.calls.length, providerCalls);

  const { api } = fixture.restart();
  const history = await detail(api, operation);
  assert.equal(history.outcome, before.outcome);
  assert.equal(history.teardown.ownerRemovedAt, receipt.observedAt);
  assert.equal(history.teardown.state, before.teardown.state);
  assert.deepEqual(history.budgets, before.budgets);
  assert.deepEqual(history.unresolved, before.unresolved);
  const response = await api.fetch(ownerRequest("/api/inventory?limit=50"));
  assert.equal(response.status, 200);
  const inventory = decodeInventoryPage(await response.json(), null, 50);
  assert.equal(inventory.next, null);
  assert.ok(inventory.items.every((item) => item.instance !== row.instance));
});

test("the default provisioning adapter exposes no name refresh capability", () => {
  const unavailable = async (): Promise<never> => {
    throw Error("Constructing the adapter should never connect");
  };
  const store = postgresBucketProvisioning(
    {
      read: unavailable,
      write: unavailable,
      settlement: unavailable,
      removal: unavailable,
    },
    fixtureBucketScope,
  );
  assert.equal("nameRefresh" in store, false);
});

test("bucket name refresh cannot write provider evidence to a different ledger scope", async (t) => {
  const fixture = await bucketProvisioningFixture();
  t.after(() => fixture.close());
  const otherScope = { ...fixtureBucketScope, namespace: "another-fixture" };
  assert.throws(
    () => fixture.nameRefresh(undefined, fixtureBucketScope, otherScope),
    /bucket name refresh scope/i,
  );
  assert.equal((await fixture.nameRefresh().status()).attempt, null);
});

test("bucket name refresh joins overlapping starts and durably replays a lost receipt", async (t) => {
  const fixture = await bucketProvisioningFixture();
  t.after(() => fixture.close());
  const refresh = fixture.nameRefresh();
  assert.deepEqual(await refresh.status(), {
    attempt: null,
    lastCompleteAt: null,
    diagnosticEligible: false,
  });
  const [first, second] = await Promise.all([
    refresh.start("owner-first", "standard"),
    fixture.nameRefresh().start("owner-second", "standard"),
  ]);
  assert.equal(first.kind, "accepted");
  assert.deepEqual(second, first);
  assert.deepEqual(
    await fixture.nameRefresh().start("owner-first", "standard"),
    first,
  );
  assert.deepEqual(
    await fixture.nameRefresh().start("owner-second", "standard"),
    first,
  );
  const { attempt } = await refresh.status();
  assert.equal(attempt?.id, first.id);
  assert.equal(attempt?.phase, "pending");
  assert.equal(attempt?.dispatches, 0);
});

test("one delivery reserves one name refresh read and complete coverage survives replay and restart", async (t) => {
  const fixture = await bucketProvisioningFixture();
  t.after(() => fixture.close());
  const scope = fixtureBucketScope;
  const started = Promise.withResolvers<void>();
  const replied = Promise.withResolvers<void>();
  const calls: string[] = [];
  const active = "ocid1.compartment.oc1..activefixture";
  const provider = {
    async discover() {
      calls.push("discover");
      started.resolve();
      await replied.promise;
      return {
        scope,
        coverage: "complete",
        nextPage: null,
        receipt: {
          requestId: "discovery",
          observedAt: new Date(fixture.now()).toISOString(),
        },
        compartments: [
          { id: active, lifecycle: "ACTIVE" },
          { id: "ocid1.compartment.oc1..deletedfixture", lifecycle: "DELETED" },
        ],
      };
    },
    async list(_scope: typeof scope, compartment: string) {
      calls.push(compartment);
      return {
        scope,
        compartment,
        coverage: "complete",
        nextPage: null,
        receipt: {
          requestId: `listing-${compartment}`,
          observedAt: new Date(fixture.now()).toISOString(),
        },
        names: compartment === active ? ["Fixture.Collision"] : [],
      };
    },
  };
  const refresh = fixture.nameRefresh(provider);
  const start = await refresh.start("complete-request", "standard");
  assert.equal(start.kind, "accepted");
  const inFlight = refresh.deliver("discovery-delivery");
  await started.promise;
  assert.equal((await refresh.status()).attempt?.dispatches, 1);
  assert.equal(
    await fixture.nameRefresh(provider).deliver("discovery-delivery"),
    "idle",
  );
  assert.equal(
    await fixture.nameRefresh(provider).deliver("overlap-delivery"),
    "idle",
  );
  replied.resolve();
  assert.equal(await inFlight, "pending");
  assert.equal(await refresh.deliver("overlap-delivery"), "idle");
  assert.equal(await refresh.deliver("root-listing"), "pending");
  assert.equal(await refresh.deliver("active-listing"), "complete");
  assert.deepEqual(calls, ["discover", scope.tenancy, active]);
  const restarted = fixture.nameRefresh(provider);
  assert.deepEqual(
    await restarted.start("complete-request", "standard"),
    start,
  );
  assert.equal(await restarted.deliver("active-listing"), "idle");
  const { attempt, lastCompleteAt } = await restarted.status();
  assert.equal(attempt?.phase, "complete");
  assert.equal(attempt?.dispatches, 3);
  assert.equal(attempt?.covered, 2);
  assert.equal(attempt?.required, 2);
  assert.equal(attempt?.observedAt, lastCompleteAt);
  assert.equal(
    (await restarted.observe("Fixture.Collision"))?.kind,
    "collision",
  );
  assert.equal((await restarted.observe("Fixture.Other"))?.kind, "available");
});

test("concurrent name refreshes can reserve the exact listing count only once in a shared tenancy", async (t) => {
  const fixture = await bucketProvisioningFixture({
    async read(name, now) {
      const evidence = await bucketReviewFixtureReader.read(name, now);
      const reading = evidence.allowances?.monthly?.requests.reading;
      assert.ok(reading && evidence.requests);
      reading.used = 49_998;
      return {
        ...evidence,
        requests: { ...evidence.requests, dispatches: [], activeReserves: [] },
      };
    },
  });
  t.after(() => fixture.close());
  let discoveries = 0;
  const discovered = Promise.withResolvers<void>();
  const provider = {
    async discover(scope: typeof fixtureBucketScope) {
      discoveries++;
      if (discoveries === 2) discovered.resolve();
      await discovered.promise;
      return {
        scope,
        coverage: "complete",
        nextPage: null,
        receipt: {
          requestId: "budget-discovery",
          observedAt: new Date(fixture.now()).toISOString(),
        },
        compartments: [
          { id: "ocid1.compartment.oc1..activefixture", lifecycle: "ACTIVE" },
        ],
      };
    },
    async list(scope: typeof fixtureBucketScope, compartment: string) {
      return {
        scope,
        compartment,
        coverage: "complete",
        nextPage: null,
        receipt: {
          requestId: `budget-listing/${compartment}`,
          observedAt: new Date(fixture.now()).toISOString(),
        },
        names: [],
      };
    },
  };
  const attempts = [
    fixture.nameRefresh(provider),
    fixture.nameRefresh(provider, {
      ...fixtureBucketScope,
      namespace: "secondFixture",
    }),
  ];
  for (const [index, refresh] of attempts.entries())
    assert.equal(
      (await refresh.start(`budget-start-${index}`, "standard")).kind,
      "accepted",
    );
  assert.deepEqual(
    (
      await Promise.all(
        attempts.map((refresh, index) =>
          refresh.deliver(`budget-discover-${index}`),
        ),
      )
    ).sort(),
    ["incomplete", "pending"],
  );
  const states = await Promise.all(attempts.map((refresh) => refresh.status()));
  const rejected = states.find(
    ({ attempt }) => attempt?.phase === "incomplete",
  );
  assert.ok(rejected?.attempt);
  assert.equal(rejected.attempt.gap, "insufficient-headroom");
  assert.equal(rejected.attempt.dispatches, 1);
  assert.equal(rejected.attempt.required, 2);
  assert.deepEqual(
    (await fixture.nameRefreshReceipts(rejected.attempt.id)).map(
      ({ requestId }) => requestId,
    ),
    ["budget-discovery"],
  );
  const successful =
    attempts[states.findIndex(({ attempt }) => attempt?.phase === "pending")];
  assert.ok(successful);
  assert.equal(await successful.deliver("budget-root"), "pending");
  assert.equal(await successful.deliver("budget-compartment"), "complete");
  const noCapacity = await successful.start("no-budget-left", "standard");
  assert.deepEqual(noCapacity, {
    kind: "rejected",
    reason: "insufficient-headroom",
  });
  assert.equal((await successful.status()).attempt?.phase, "complete");
});

test("an Unknown-headroom diagnostic protects cleanup and spends its monthly slot at the first durable dispatch", async (t) => {
  let external: "unclassified" | "none" | "missing" = "unclassified";
  const fixture = await bucketProvisioningFixture({
    async read(name, now) {
      const evidence = await bucketReviewFixtureReader.read(name, now);
      if (name !== "Fixture.Refresh") return evidence;
      assert.ok(evidence.allowances?.monthly && evidence.requests);
      evidence.allowances.monthly.requests = {
        gap: "usage-coverage-unverified",
        reading: null,
      };
      return {
        ...evidence,
        requests:
          external === "missing"
            ? null
            : {
                ...evidence.requests,
                dispatches: [],
                activeReserves:
                  external === "unclassified"
                    ? [{ id: "external", requests: 1 }]
                    : [],
              },
      };
    },
  });
  t.after(() => fixture.close());
  let discoveries = 0;
  const refresh = fixture.nameRefresh({
    async discover(scope) {
      discoveries++;
      return {
        scope,
        coverage: "complete",
        nextPage: null,
        compartments: [],
        receipt: {
          requestId: "diagnostic-discovery",
          observedAt: new Date(fixture.now()).toISOString(),
        },
      };
    },
    async list() {
      throw Error("Cleanup must prevent this listing");
    },
  });
  assert.deepEqual(await refresh.start("unknown-standard", "standard"), {
    kind: "rejected",
    reason: "headroom-unknown",
  });
  assert.deepEqual(await refresh.start("unknown-cleanup", "diagnostic"), {
    kind: "rejected",
    reason: "cleanup-unverified",
  });
  external = "missing";
  assert.deepEqual(await refresh.start("missing-cleanup", "diagnostic"), {
    kind: "rejected",
    reason: "cleanup-unverified",
  });
  external = "none";
  assert.equal(
    (await refresh.start("discarded-diagnostic", "diagnostic")).kind,
    "accepted",
  );
  fixture.advanceClock(600_001);
  assert.equal((await refresh.status()).attempt?.gap, "expired");
  const { api } = fixture.restart();
  const plan = await offer(api);
  const approved = await api.fetch(
    ownerRequest(approvalPath, { plan: plan.approval.id }),
  );
  assert.equal(approved.status, 200);
  const { operation } = await approved.json();
  assert.deepEqual(await refresh.start("local-cleanup", "diagnostic"), {
    kind: "rejected",
    reason: "cleanup-reserve-active",
  });
  assert.equal(
    (await api.fetch(ownerRequest(cancelPath, { operation }))).status,
    200,
  );
  assert.equal(
    (await refresh.start("available-diagnostic", "diagnostic")).kind,
    "accepted",
  );
  assert.equal(await refresh.deliver("diagnostic-discovery"), "pending");
  assert.equal(discoveries, 1);
  external = "unclassified";
  assert.equal(await refresh.deliver("diagnostic-listing"), "incomplete");
  assert.equal((await refresh.status()).attempt?.gap, "cleanup-unverified");
  assert.equal((await refresh.status()).attempt?.dispatches, 1);
  external = "none";
  assert.deepEqual(await refresh.start("spent-diagnostic", "diagnostic"), {
    kind: "rejected",
    reason: "diagnostic-limit-reached",
  });
});

test("the delivery that persists its own refresh expiry returns incomplete", async (t) => {
  const fixture = await bucketProvisioningFixture();
  t.after(() => fixture.close());
  const refresh = fixture.nameRefresh({
    async discover(scope) {
      const observedAt = new Date(fixture.now()).toISOString();
      fixture.advanceClock(600_001);
      return {
        scope,
        coverage: "complete",
        nextPage: null,
        compartments: [],
        receipt: { requestId: "late-discovery", observedAt },
      };
    },
    async list() {
      assert.fail("An expired discovery cannot lead to a listing");
    },
  });
  assert.equal(
    (await refresh.start("expires-before-delivery", "standard")).kind,
    "accepted",
  );
  fixture.advanceClock(600_001);
  assert.equal(await refresh.deliver("expiry-without-dispatch"), "incomplete");
  assert.equal((await refresh.status()).attempt?.dispatches, 0);
  assert.equal(await refresh.deliver("expiry-without-dispatch"), "idle");

  assert.equal(
    (await refresh.start("expires-during-discovery", "standard")).kind,
    "accepted",
  );
  assert.equal(await refresh.deliver("expiry-after-dispatch"), "incomplete");
  const { attempt } = await refresh.status();
  assert.equal(attempt?.gap, "expired");
  assert.equal(attempt?.dispatches, 1);
  assert.equal(attempt?.required, null);
});

test("the database clock projects and persists refresh expiry while retaining only the committed listing charges", async (t) => {
  const fixture = await bucketProvisioningFixture({
    async read(name, now) {
      const evidence = await bucketReviewFixtureReader.read(name, now);
      const reading = evidence.allowances?.monthly?.requests.reading;
      assert.ok(reading && evidence.requests);
      reading.used = 49_797;
      reading.accountingCutoff = new Date(
        Date.UTC(2030, 5, 15, 11, 59),
      ).toISOString();
      reading.reportedThrough = reading.accountingCutoff;
      return {
        ...evidence,
        requests: { ...evidence.requests, dispatches: [], activeReserves: [] },
      };
    },
  });
  t.after(() => fixture.close());
  fixture.advanceClock(Date.UTC(2030, 5, 15, 12) - fixture.now());
  const started = Promise.withResolvers<void>();
  const replied = Promise.withResolvers<void>();
  const refresh = fixture.nameRefresh({
    async discover(scope) {
      return {
        scope,
        coverage: "complete",
        nextPage: null,
        receipt: {
          requestId: "expiry-discovery",
          observedAt: new Date(fixture.now()).toISOString(),
        },
        compartments: [
          { id: "ocid1.compartment.oc1..expiryfirst", lifecycle: "ACTIVE" },
          { id: "ocid1.compartment.oc1..expirysecond", lifecycle: "ACTIVE" },
        ],
      };
    },
    async list(scope, compartment) {
      if (compartment !== scope.tenancy) {
        started.resolve();
        await replied.promise;
      }
      return {
        scope,
        compartment,
        coverage: "complete",
        nextPage: null,
        names: ["Fixture.Late"],
        receipt: {
          requestId: "expiry-listing",
          observedAt: new Date(fixture.now()).toISOString(),
        },
      };
    },
  });
  const start = await refresh.start("expiry-start", "standard");
  assert.equal(start.kind, "accepted");
  assert.equal(await refresh.deliver("expiry-discovery"), "pending");
  const { api } = fixture.restart();
  assert.equal((await offer(api)).requests.remaining, 200);
  assert.equal(await refresh.deliver("expiry-root"), "pending");
  const blocked = refresh.deliver("expiry-first-compartment");
  await started.promise;
  fixture.advanceClock(600_001);
  const projected = await refresh.status();
  assert.equal(projected.attempt?.gap, "expired");
  assert.equal(projected.attempt?.dispatches, 3);
  assert.equal(projected.attempt?.covered, 1);
  assert.equal(projected.lastCompleteAt, null);
  fixture.advanceClock(-600_001);
  assert.equal((await refresh.status()).attempt?.phase, "pending");
  fixture.advanceClock(600_001);
  const after = await offer(api);
  assert.equal(after.requests.remaining, 201);
  assert.equal(after.requests.uncertain, 1);
  assert.equal(after.requests.reserved, 0);
  fixture.advanceClock(-600_001);
  assert.equal((await refresh.status()).attempt?.gap, "expired");
  fixture.advanceClock(600_001);
  replied.resolve();
  assert.equal(await blocked, "idle");
  assert.equal(await refresh.observe("Fixture.Late"), null);
  assert.deepEqual(await refresh.status(), projected);
  assert.deepEqual(await refresh.start("expiry-start", "standard"), start);
});

test("the UTC rollover expires pending refreshes and opens the new month's diagnostic slot", async (t) => {
  const fixture = await bucketProvisioningFixture({
    async read(name, now) {
      const evidence = await bucketReviewFixtureReader.read(name, now);
      assert.ok(evidence.allowances?.monthly && evidence.requests);
      evidence.allowances.monthly.requests = {
        gap: "usage-coverage-unverified",
        reading: null,
      };
      return {
        ...evidence,
        requests: { ...evidence.requests, dispatches: [], activeReserves: [] },
      };
    },
  });
  t.after(() => fixture.close());
  const rollover = Date.UTC(2031, 0, 1);
  fixture.advanceClock(rollover - 60_000 - fixture.now());
  const refresh = fixture.nameRefresh({
    async discover(scope) {
      return {
        scope,
        coverage: "complete",
        nextPage: null,
        compartments: [],
        receipt: {
          requestId: "rollover-discovery",
          observedAt: new Date(fixture.now()).toISOString(),
        },
      };
    },
    async list(scope, compartment) {
      return {
        scope,
        compartment,
        coverage: "complete",
        nextPage: null,
        names: [],
        receipt: {
          requestId: "rollover-listing",
          observedAt: new Date(fixture.now()).toISOString(),
        },
      };
    },
  });
  const first = await refresh.start("before-rollover", "diagnostic");
  assert.equal(first.kind, "accepted");
  assert.equal(await refresh.deliver("old-month-delivery"), "pending");
  assert.equal(
    (await refresh.status()).attempt?.expiresAt,
    new Date(rollover).toISOString(),
  );
  fixture.advanceClock(60_001);
  assert.equal((await refresh.status(first.id)).attempt?.gap, "period-ended");
  assert.deepEqual(await refresh.start("before-rollover", "diagnostic"), first);
  const second = await refresh.start("after-rollover", "diagnostic");
  assert.equal(second.kind, "accepted");
  assert.notDeepEqual(first, second);
  assert.equal(await refresh.deliver("old-month-delivery"), "idle");
  assert.equal(await refresh.deliver("new-month-discovery"), "pending");
  assert.equal(await refresh.deliver("new-month-listing"), "complete");
  assert.equal((await refresh.status(first.id)).attempt?.dispatches, 1);
  assert.equal((await refresh.status(second.id)).attempt?.dispatches, 2);
});

test("incomplete or paginated reads supersede qualification and retain the last complete observation", async (t) => {
  const fixture = await bucketProvisioningFixture();
  t.after(() => fixture.close());
  type ResponseFault = {
    discovery?: Record<string, unknown>;
    listing?: Record<string, unknown>;
  };
  let fault: ResponseFault = {};
  const refresh = fixture.nameRefresh({
    async discover(scope) {
      return {
        scope,
        coverage: "complete",
        nextPage: null,
        compartments: [],
        receipt: {
          requestId: "coverage-discovery",
          observedAt: new Date(fixture.now()).toISOString(),
        },
        ...fault.discovery,
      };
    },
    async list(scope, compartment) {
      return {
        scope,
        compartment,
        coverage: "complete",
        nextPage: null,
        names: [],
        receipt: {
          requestId: "coverage-listing",
          observedAt: new Date(fixture.now()).toISOString(),
        },
        ...fault.listing,
      };
    },
  });
  const full = await refresh.start("complete-coverage-start", "standard");
  assert.equal(full.kind, "accepted");
  assert.equal(await refresh.deliver("complete-coverage-discover"), "pending");
  fixture.advanceClock(60_000);
  assert.equal(await refresh.deliver("complete-coverage-listing"), "complete");
  const complete = await refresh.observe("Fixture.Unused");
  assert.equal(complete?.kind, "available");
  assert.equal(complete?.refreshId, full.id);
  const lastCompleteAt = complete.observedAt;

  const cases: { fault: ResponseFault; gap: string; dispatches: number }[] = [
    {
      fault: { discovery: { nextPage: "more" } },
      gap: "paginated",
      dispatches: 1,
    },
    {
      fault: {
        discovery: {
          compartments: [
            { id: "ocid1.compartment.oc1..transition", lifecycle: "DELETING" },
          ],
        },
      },
      gap: "compartment-lifecycle-unverified",
      dispatches: 1,
    },
    {
      fault: {
        discovery: {
          compartments: [
            { id: "ocid1.compartment.oc1..transition", lifecycle: "FUTURE" },
          ],
        },
      },
      gap: "compartment-lifecycle-unverified",
      dispatches: 1,
    },
    {
      fault: {
        discovery: {
          compartments: Array.from({ length: 7 }, (_, index) => ({
            id: `ocid1.compartment.oc1..limitfixture${index}`,
            lifecycle: "ACTIVE",
          })),
        },
      },
      gap: "listing-limit-exceeded",
      dispatches: 1,
    },
    {
      fault: { listing: { coverage: "partial" } },
      gap: "partial-coverage",
      dispatches: 2,
    },
    {
      fault: { listing: { nextPage: "more" } },
      gap: "paginated",
      dispatches: 2,
    },
    {
      fault: { listing: { compartment: fixtureBucketScope.compartment } },
      gap: "wrong-scope",
      dispatches: 2,
    },
    {
      fault: { listing: { names: ["bad space"] } },
      gap: "invalid-reply",
      dispatches: 2,
    },
  ];
  for (const [index, item] of cases.entries()) {
    fault = item.fault;
    assert.equal(
      (await refresh.start(`invalid-coverage-${index}`, "standard")).kind,
      "accepted",
    );
    assert.equal(await refresh.observe("Fixture.Unused"), null);
    const discovery = await refresh.deliver(`invalid-discovery-${index}`);
    if (item.dispatches === 1) assert.equal(discovery, "incomplete");
    else {
      assert.equal(discovery, "pending");
      assert.equal(
        await refresh.deliver(`invalid-listing-${index}`),
        "incomplete",
      );
    }
    const status = await refresh.status();
    assert.equal(status.attempt?.gap, item.gap);
    assert.equal(status.attempt?.dispatches, item.dispatches);
    if (item.gap === "listing-limit-exceeded") {
      assert.ok(status.attempt);
      assert.equal(status.attempt.required, 8);
      assert.deepEqual(
        (await fixture.nameRefreshReceipts(status.attempt.id)).map(
          ({ requestId }) => requestId,
        ),
        ["coverage-discovery"],
      );
    }
    assert.equal(status.lastCompleteAt, lastCompleteAt);
    assert.equal(await refresh.observe("Fixture.Unused"), null);
  }

  fault = {};
  assert.equal(
    (await refresh.start("new-complete-coverage", "standard")).kind,
    "accepted",
  );
  const beforeDiscovery = fixture.now();
  assert.equal(await refresh.deliver("new-complete-discovery"), "pending");
  fixture.advanceClock(60_000);
  assert.equal(await refresh.deliver("new-complete-listing"), "complete");
  const observed = await refresh.observe("Fixture.Unused");
  assert.ok(
    observed && Date.parse(observed.observedAt) - beforeDiscovery < 60_000,
  );
  fixture.advanceClock(
    Date.parse(observed.observedAt) + 900_001 - fixture.now(),
  );
  assert.equal(await refresh.observe("Fixture.Unused"), null);
  assert.equal((await refresh.status()).attempt?.phase, "complete");
});

test("a timed-out provider reply cannot advance coverage or keep unused listing holds", async (t) => {
  const fixture = await bucketProvisioningFixture(undefined, undefined, 250);
  t.after(() => fixture.close());
  const refresh = fixture.nameRefresh({
    async discover(scope) {
      return {
        scope,
        coverage: "complete",
        nextPage: null,
        compartments: [],
        receipt: {
          requestId: "timeout-discovery",
          observedAt: new Date(fixture.now()).toISOString(),
        },
      };
    },
    async list(scope, compartment) {
      await delay(350);
      return {
        scope,
        compartment,
        coverage: "complete",
        nextPage: null,
        names: ["Fixture.TooLate"],
        receipt: {
          requestId: "timedout-listing",
          observedAt: new Date(fixture.now()).toISOString(),
        },
      };
    },
  });
  assert.equal(
    (await refresh.start("provider-timeout-start", "standard")).kind,
    "accepted",
  );
  assert.equal(await refresh.deliver("provider-timeout-discovery"), "pending");
  await refresh.deliver("provider-timeout-listing");
  const status = await refresh.status();
  assert.equal(status.attempt?.phase, "incomplete");
  assert.equal(status.attempt?.gap, "provider-timeout");
  assert.equal(status.attempt?.covered, 0);
  assert.equal(status.attempt?.dispatches, 2);
  assert.equal(await refresh.observe("Fixture.TooLate"), null);
});

test("dispatch blocked across the cutoff spends neither a provider request nor the diagnostic slot", async (t) => {
  const fixture = await bucketProvisioningFixture({
    async read(name, now) {
      const evidence = await bucketReviewFixtureReader.read(name, now);
      assert.ok(evidence.allowances?.monthly && evidence.requests);
      evidence.allowances.monthly.requests = {
        gap: "usage-coverage-unverified",
        reading: null,
      };
      return {
        ...evidence,
        requests: { ...evidence.requests, dispatches: [], activeReserves: [] },
      };
    },
  });
  t.after(() => fixture.close());
  fixture.advanceClock(Date.UTC(2031, 0, 10) - fixture.now());
  let discoveries = 0;
  const refresh = fixture.nameRefresh({
    async discover() {
      discoveries++;
      throw Error("Unexpected diagnostic discovery");
    },
    async list() {
      assert.fail("An expired discovery cannot lead to a listing");
    },
  });
  assert.equal(
    (await refresh.start("blocked-diagnostic", "diagnostic")).kind,
    "accepted",
  );
  fixture.advanceClock(590_000);
  const blocker = await fixture.blockNameRefreshDispatch();
  const delivery = refresh.deliver("blocked-past-cutoff");
  try {
    await blocker.waitUntilBlocked();
    fixture.advanceClock(11_000);
  } finally {
    await blocker.release();
  }
  assert.equal(await delivery, "incomplete");
  assert.equal(discoveries, 0);
  assert.equal((await refresh.status()).attempt?.dispatches, 0);
  assert.equal((await refresh.status()).attempt?.gap, "expired");
  assert.equal(
    (await refresh.start("replacement-diagnostic", "diagnostic")).kind,
    "accepted",
  );
});

test("refresh does not commit a dispatch when headroom expires during renewed evidence intake", async (t) => {
  let advanceDuringRead: (() => void) | undefined;
  const fixture = await bucketProvisioningFixture({
    async read(name, now) {
      const evidence = await bucketReviewFixtureReader.read(name, now);
      const reading = evidence.allowances?.monthly?.requests.reading;
      assert.ok(reading);
      reading.expiresAt = new Date(now + 1000).toISOString();
      advanceDuringRead?.();
      return evidence;
    },
  });
  t.after(() => fixture.close());
  const refresh = fixture.nameRefresh();
  assert.equal(
    (await refresh.start("recheck-start", "standard")).kind,
    "accepted",
  );
  advanceDuringRead = () => fixture.advanceClock(1001);
  assert.equal(await refresh.deliver("recheck-discovery"), "incomplete");
  assert.equal((await refresh.status()).attempt?.gap, "headroom-stale");
  assert.equal((await refresh.status()).attempt?.dispatches, 0);
});
