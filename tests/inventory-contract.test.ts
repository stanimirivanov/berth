import assert from "node:assert/strict";
import test from "node:test";
import { retainedInventoryLedger } from "../src/application/retained-trial-ledger/inventory.ts";

test("the Inventory projection rejects presence without its dated observation or uncertainty reason", async () => {
  const at = "2026-01-01T10:00:00+00:00";
  const row = {
    instance: "10000000-0000-4000-8000-000000000001",
    displayName: "fixture",
    region: "eu-frankfurt-1",
    operation: "20000000-0000-4000-8000-000000000001",
    observedAt: at,
    presence: "verified-present",
    lastVerifiedAt: at,
    uncertainty: null,
  };
  const page = {
    offering: "oci-object-storage-bucket",
    coverage: "incomplete",
    items: [row],
    next: null,
  };
  const read = (result: unknown) =>
    retainedInventoryLedger({
      async query() {
        return { rows: [{ result }] };
      },
    }).page();

  assert.deepEqual(await read(page), page);
  assert.deepEqual(
    await read({ ...page, items: [{ ...row, privateProviderId: "fixture" }] }),
    page,
  );
  for (const malformed of [
    { lastVerifiedAt: null },
    { uncertainty: "delete-unresolved" },
    { presence: "uncertain", uncertainty: null },
    { observedAt: "invalid" },
  ]) {
    await assert.rejects(read({ ...page, items: [{ ...row, ...malformed }] }));
  }
});

test("retained Inventory requires canonical History fields and a progressing bounded page", async () => {
  const older = "10000000-0000-0000-0000-000000000001";
  const at = "2024-02-29T10:00:00.123456+02:30";
  const row = {
    instance: "10000000-0000-0000-0000-000000000002",
    displayName: "fixture",
    region: "eu-frankfurt-1",
    operation: "abcdef00-0000-4000-8000-000000000001",
    presence: "uncertain",
    observedAt: at,
    lastVerifiedAt: null,
    uncertainty: "create-unresolved",
  };
  const page = {
    offering: "oci-object-storage-bucket",
    coverage: "complete",
    items: [row],
    next: row.instance,
  };
  const read = (result: unknown, after = older) =>
    retainedInventoryLedger({
      async query() {
        return { rows: [{ result }] };
      },
    }).page(after, 1);

  assert.deepEqual(await read({ ...page, privateEvidence: "fixture" }), page);
  for (const replacement of [
    { observedAt: "2026-02-30T10:00:00Z" },
    { observedAt: "2026-01-01" },
    { lastVerifiedAt: "2026-02-30T10:00:00Z" },
    { operation: undefined },
    { operation: row.operation.toUpperCase() },
    { operation: "abcdef00-0000-1000-8000-000000000001" },
    { operation: "abcdef00-0000-4000-7000-000000000001" },
    { instance: undefined },
    { instance: "" },
    { instance: `${row.instance}\n` },
  ]) {
    await assert.rejects(
      read({ ...page, items: [{ ...row, ...replacement }] }),
    );
  }
  await assert.rejects(read({ ...page, items: [row, row] }));
  await assert.rejects(read({ ...page, items: [] }));
  await assert.rejects(read({ ...page, next: older }));
  await assert.rejects(
    read({ ...page, next: "10000000-0000-0000-0000-000000000003" }),
  );
  await assert.rejects(read(page, row.instance));
  await assert.rejects(read(page, "10000000-0000-0000-0000-000000000003"));
  assert.deepEqual(await read({ ...page, items: [], next: null }), {
    ...page,
    items: [],
    next: null,
  });
});
