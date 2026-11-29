import assert from "node:assert/strict";
import test from "node:test";
import { fixtureBucketScope } from "../scripts/bucket-review-fixtures.ts";
import type { BucketRetryProof } from "../src/application/bucket-provisioning/contract.ts";
import { bucketRetryActions } from "../src/application/bucket-provisioning/retry.ts";

test("a Retry read whose monotonic deadline expires before dispatch stays inconclusive", async (t) => {
  let now = 0;
  let samples = 0;
  t.mock.method(performance, "now", () => {
    if (++samples === 2)
      queueMicrotask(() => {
        now = 100;
      });
    return now;
  });
  let settled: BucketRetryProof | undefined;
  const dispatch = bucketRetryActions(
    {
      async status() {
        return null;
      },
      async begin() {
        return {
          id: "fixture-read",
          source: "fixture-write",
          target: {
            ...fixtureBucketScope,
            name: "Fixture.Deadline",
            instance: "fixture-instance",
          },
          expectedId: null,
          remainingMs: 50,
        };
      },
      async finish(_operation, _read, proof) {
        settled = proof;
        return null;
      },
      async continuation() {
        return null;
      },
    },
    {
      async inspect() {
        return { kind: "create-cannot-complete", dispatch: "fixture-write" };
      },
      async create() {
        throw Error("Unexpected create");
      },
      async get() {
        throw Error("Unexpected unscoped read");
      },
    },
    async () => ({ kind: "waiting" }),
  );
  await dispatch("start", "fixture-operation", {
    id: "fixture-session",
    issuedAt: 0,
    expiresAt: 50,
  });
  assert.deepEqual(settled, { kind: "inconclusive" });
});
