import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  bucketReviewFixtureReader,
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
) {
  const response = await api.fetch(ownerRequest(`${reviewPath}?name=${name}`));
  assert.equal(response.status, 200);
  const plan = await response.json();
  assert.equal(plan.kind, "plan");
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.approval.namespace, "bucketReviewFixture");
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
    plan.validUntil,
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
  await delay(Math.max(0, Date.parse(plan.validUntil) - Date.now()) + 50);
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
  assert.equal(inventory.items.length, 1);
  assert.deepEqual(
    inventory.items.map((row: Record<string, unknown>) => ({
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
  assert.equal(inventory.items[0].instance, fake.calls[0]?.target.instance);
  assert.equal(
    inventory.items[0].lastVerifiedAt,
    inventory.items[0].observedAt,
  );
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
  assert.deepEqual(
    (await (await api.fetch(ownerRequest("/api/inventory"))).json()).items,
    [],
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
  assert.equal((await detail(api, receipt.operation)).outcome, "failed");
  assert.deepEqual(fake.calls, []);
});

test("expiry of a queued authorization spends zero requests and makes the name reviewable again", async (t) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        const reading = evidence.allowances?.monthly?.requests.reading;
        if (reading) reading.expiresAt = new Date(now + 750).toISOString();
        return evidence;
      },
    },
    fake.provider,
  );
  t.after(() => fixture.close());
  const { api, schedule } = fixture.restart();
  const plan = await offer(api);
  const receipt = await (
    await api.fetch(ownerRequest(approvalPath, { plan: plan.approval.id }))
  ).json();
  await delay(Math.max(0, Date.parse(plan.validUntil) - Date.now()) + 50);
  assert.equal(
    (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    "idle",
  );
  const record = await detail(api, receipt.operation);
  assert.equal(record.outcome, "failed");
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
  assert.equal(inventory.items[0].presence, "uncertain");
  assert.equal(inventory.items[0].lastVerifiedAt, null);
});
