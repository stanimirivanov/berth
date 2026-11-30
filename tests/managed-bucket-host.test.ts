import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { managedBucketFunction, managedBucketSchedule } from "../neon.ts";
import { managedBucketHost } from "../src/managed-bucket/host.ts";

test("the managed Function and disabled trigger satisfy the Neon deployment descriptor contract", () => {
  assert.match(managedBucketFunction.slug, /^[a-z0-9]{1,20}$/);
  assert.deepEqual(managedBucketSchedule, {
    type: "schedule",
    function_slug: managedBucketFunction.slug,
    name: "berth-managed-bucket",
    function_path: "/scheduled",
    enabled: false,
    schedule: { cron: "* * * * *" },
  });
});

test("managed Neon entry fails closed without hosted bindings and has no owner or scheduler fallback", async () => {
  const host = managedBucketHost({});
  const response = await host.fetch(
    new Request("https://managed.example.test/api/inventory"),
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    error: "managed-bucket-unavailable",
  });
  const intake = await host.fetch(
    new Request("https://managed.example.test/api/owner-teardown-evidence", {
      method: "POST",
    }),
  );
  assert.equal(intake.status, 404);
});

test("the independent teardown command requires private file inputs and redacts errors", () => {
  const result = spawnSync(
    process.execPath,
    [
      "dist/scripts/managed-bucket-owner-receipt.js",
      "--scope-file",
      "synthetic-private-path",
      "--database-url-file",
      "synthetic-database-path",
      "--receipt-file",
      "synthetic-receipt-path",
    ],
    { encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^Managed bucket receipt submission stopped\./);
  assert.doesNotMatch(result.stderr, /synthetic-|Error:|node:internal/);
});
