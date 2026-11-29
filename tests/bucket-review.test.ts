import assert from "node:assert/strict";
import test from "node:test";
import { decodeBucketReview } from "../contracts/bucket-review.ts";
import {
  bucketReviewFixtureReader,
  fixtureNames,
} from "../scripts/bucket-review-fixtures.ts";
import { bucketReviewApi } from "../src/application/bucket-review/api.ts";
import { reviewBucket } from "../src/application/bucket-review/review.ts";

test("a delayed meter and a partly spent active reserve charge each Berth request once", async () => {
  const now = Date.parse("2026-11-28T14:15:00.000Z");
  const target = {
    tenancy: "ocid1.tenancy.oc1..bucketreviewfixture",
    region: "eu-frankfurt-1",
  };
  const cutoff = "2026-11-28T14:00:00.000Z";
  const observedAt = "2026-11-28T14:10:00.000Z";
  const periodStart = "2026-11-01T00:00:00.000Z";
  const periodEnd = "2026-12-01T00:00:00.000Z";
  const review = await reviewBucket(
    "Fixture.Name",
    {
      async read() {
        return {
          target,
          account: { ...target, plan: "always-free-only", observedAt },
          bucket: { kind: "available", observedAt },
          allowances: {
            attemptedAt: observedAt,
            gap: null,
            reading: {
              usedBytes: 17_000_000_000,
              limitBytes: 20_000_000_000,
              source: "OCI",
              observedAt,
              respondedAt: observedAt,
              accountingCutoff: cutoff,
              expiresAt: "2026-11-28T16:00:00.000Z",
            },
            monthly: {
              requests: {
                gap: null,
                reading: {
                  sku: "B91627",
                  used: 49_790,
                  source: "OCI Usage API",
                  periodStart,
                  periodEnd,
                  observedAt,
                  respondedAt: observedAt,
                  reportedThrough: cutoff,
                  accountingCutoff: cutoff,
                  coverage: "complete",
                  expiresAt: "2026-11-28T16:00:00.000Z",
                },
              },
              outbound: { gap: "outbound-scope-unverified", reading: null },
            },
          },
          requests: {
            periodStart,
            observedAt,
            dispatches: [
              {
                id: "counted",
                reserve: "cleanup",
                chargedAt: cutoff,
                dispatchedAt: cutoff,
              },
              {
                id: "delayed",
                reserve: "cleanup",
                chargedAt: observedAt,
                dispatchedAt: observedAt,
              },
              {
                id: "unresolved",
                reserve: "cleanup",
                chargedAt: null,
                dispatchedAt: "2026-11-28T13:58:00.000Z",
              },
              {
                id: "unreserved",
                chargedAt: observedAt,
                dispatchedAt: observedAt,
              },
            ],
            activeReserves: [{ id: "cleanup", requests: 10 }],
          },
        };
      },
    },
    () => now,
  );
  assert.equal(review.kind, "plan");
  assert.deepEqual(review.requests, {
    status: "current",
    used: 49_800,
    remaining: 200,
    expiresAt: "2026-11-28T14:25:00.000Z",
    unreported: 2,
    uncertain: 1,
    reserved: 7,
  });
  assert.deepEqual(review.blockers, []);
});

test("a review bearer cannot authorize any write or bypass same-origin owner access", async () => {
  const bearer = "f".repeat(40);
  const api = bucketReviewApi(bearer, async () => {
    assert.fail(
      "An unauthorized or non-review request reached the application",
    );
  });
  const url = "http://127.0.0.1:4201/api/inventory/bucket-review?name=Fixture";
  const authorization = `Bearer ${bearer}`;
  const response = await api.fetch(
    new Request(url, { method: "POST", headers: { authorization } }),
  );
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET");
  assert.equal((await api.fetch(new Request(url))).status, 401);
  assert.equal(
    (
      await api.fetch(
        new Request(url, {
          headers: { authorization, "sec-fetch-site": "cross-site" },
        }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await api.fetch(
        new Request(`${url}&name=Other`, { headers: { authorization } }),
      )
    ).status,
    400,
  );
});

test("incomplete, duplicated or out-of-period ledger evidence cannot prove request headroom", async () => {
  const now = Date.parse("2026-11-28T14:15:00.000Z");
  const name = fixtureNames.accepted;
  const evidence = await bucketReviewFixtureReader.read(name, now);
  const ledger = evidence.requests;
  assert.ok(ledger);
  for (const requests of [
    null,
    { ...ledger, periodStart: "2026-10-01T00:00:00.000Z" },
    { ...ledger, observedAt: "2026-11-28T14:15:01.000Z" },
    { ...ledger, dispatches: [...ledger.dispatches, ...ledger.dispatches] },
    { ...ledger, activeReserves: [{ id: "another-cleanup", requests: 1 }] },
  ]) {
    const review = await reviewBucket(
      name,
      {
        async read() {
          return { ...evidence, requests };
        },
      },
      () => now,
    );
    assert.equal(review.kind, "plan");
    assert.deepEqual(review.requests, { status: "unknown" });
    assert.deepEqual(review.blockers, ["request-accounting-unverified"]);
    assert.equal(review.validUntil, null);
  }
});

test("review requalifies saved evidence if the awaited read crosses the UTC billing month", async () => {
  const before = Date.parse("2026-11-30T23:59:30.000Z");
  const after = Date.parse("2026-12-01T00:00:00.000Z");
  const name = fixtureNames.accepted;
  let clock = before;
  const review = await reviewBucket(
    name,
    {
      async read(_name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        clock = after;
        return evidence;
      },
    },
    () => clock,
  );
  assert.equal(review.kind, "plan");
  assert.equal(review.storage.status, "current");
  assert.deepEqual(review.requests, { status: "stale" });
  assert.deepEqual(review.blockers, ["requests-unverified"]);
  assert.equal(review.validUntil, null);
});

test("the owner can review a dot-only name as a query and cannot change the target in the response", async () => {
  const bearer = "f".repeat(40);
  const now = Date.parse("2026-11-28T14:15:00.000Z");
  const url = "http://127.0.0.1:4201/api/inventory/bucket-review?name=..";
  const request = () =>
    new Request(url, { headers: { authorization: `Bearer ${bearer}` } });
  const api = bucketReviewApi(bearer, (name) =>
    reviewBucket(name, bucketReviewFixtureReader, () => now),
  );
  const verified = await api.fetch(request());
  assert.equal(verified.status, 200);
  assert.equal(verified.headers.get("cache-control"), "no-store");
  const review: unknown = await verified.json();
  assert.ok(review && typeof review === "object" && "name" in review);
  assert.equal(review.name, "..");
  const mismatched = bucketReviewApi(bearer, async () => ({
    kind: "collision",
    name: "Other.Name",
  }));
  assert.equal((await mismatched.fetch(request())).status, 503);
});

test("bucket review decoding rejects contradictory allowance, eligibility and response claims", async (t) => {
  const now = Date.parse("2026-11-28T14:15:00.000Z");
  const plan = await reviewBucket(
    fixtureNames.outbound,
    bucketReviewFixtureReader,
    () => now,
  );
  const blocked = await reviewBucket(
    fixtureNames.exhausted,
    bucketReviewFixtureReader,
    () => now,
  );
  assert.equal(plan.kind, "plan");
  assert.equal(plan.storage.status, "current");
  assert.equal(plan.requests.status, "current");
  assert.equal(plan.outbound.status, "current");
  assert.equal(blocked.kind, "plan");
  assert.deepEqual(decodeBucketReview(plan, plan.name), plan);
  assert.deepEqual(decodeBucketReview(blocked, blocked.name), blocked);

  for (const [description, response] of [
    ["unknown required storage", { ...plan, storage: { status: "unknown" } }],
    [
      "exhausted storage without its blocker",
      {
        ...plan,
        storage: { ...plan.storage, used: 20_000_000_000, remaining: 0 },
      },
    ],
    [
      "impossible storage arithmetic",
      { ...plan, storage: { ...plan.storage, remaining: 20_000_000_000 } },
    ],
    ["unknown required requests", { ...plan, requests: { status: "unknown" } }],
    [
      "insufficient requests without their blocker",
      { ...plan, requests: { ...plan.requests, used: 49_801, remaining: 199 } },
    ],
    [
      "impossible request arithmetic",
      { ...plan, requests: { ...plan.requests, remaining: 50_000 } },
    ],
    [
      "adjustments exceeding effective requests",
      { ...plan, requests: { ...plan.requests, reserved: plan.requests.used } },
    ],
    [
      "impossible outbound arithmetic",
      { ...plan, outbound: { ...plan.outbound, remaining: 10_000_000 } },
    ],
    [
      "an unverified account with current allowances",
      {
        ...plan,
        accountVerified: false,
        accountExpiresAt: null,
        blockers: ["account-unverified"],
        validUntil: null,
      },
    ],
    [
      "an unverified account without its blocker",
      {
        ...plan,
        accountVerified: false,
        accountExpiresAt: null,
        storage: { status: "stale" },
        requests: { status: "stale" },
        outbound: { status: "unknown" },
        blockers: ["storage-unverified", "requests-unverified"],
        validUntil: null,
      },
    ],
    [
      "an expired current meter",
      { ...plan, outbound: { ...plan.outbound, expiresAt: plan.reviewedAt } },
    ],
    [
      "a claim beyond the maximum account qualification lifetime",
      { ...plan, accountExpiresAt: "2026-11-29T14:15:00.001Z" },
    ],
    [
      "a meter outliving account eligibility",
      {
        ...plan,
        outbound: { ...plan.outbound, expiresAt: "2026-11-30T00:00:00.000Z" },
      },
    ],
    [
      "an eligibility deadline outliving required headroom",
      { ...plan, validUntil: "2026-11-28T14:25:01.000Z" },
    ],
    [
      "a blocked plan with an eligibility deadline",
      { ...plan, blockers: ["name-unverified"] },
    ],
    [
      "duplicate blockers",
      { ...blocked, blockers: [...blocked.blockers, ...blocked.blockers] },
    ],
    [
      "a blocker contradicted by current headroom",
      { ...plan, blockers: ["storage-unverified"], validUntil: null },
    ],
    [
      "an unavailable meter with quantities",
      { ...plan, outbound: { ...plan.outbound, status: "unknown" } },
    ],
    [
      "a result shape with unrelated fields",
      { ...plan, operation: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa22" },
    ],
    [
      "a collision with plan fields",
      { kind: "collision", name: plan.name, storage: plan.storage },
    ],
    [
      "execution limits with unrecognized fields",
      { ...plan, limits: { ...plan.limits, monthly: 50_000 } },
    ],
  ] as const) {
    await t.test(description, () => {
      assert.throws(() => decodeBucketReview(response, response.name));
    });
  }
});
