import assert from "node:assert/strict";
import test from "node:test";
import { makeLedger } from "../src/trial/ledger.ts";

const operation = "00000000-0000-4000-8000-000000000001";
const owner = "00000000-0000-4000-8000-000000000002";
const attempt = "00000000-0000-4000-8000-000000000003";
const request = "00000000-0000-4000-8000-000000000004";
const rejected = {
  message: "Ledger rejected or outcome uncertain; reconcile without retry",
};

test("ledger rejects an absent or mismatched claim and malformed reservation", async () => {
  const claim = { operation, owner, generation: "1" };
  const ledger = (rows: Record<string, unknown>[]) =>
    makeLedger({ query: async () => ({ rows }) });
  for (const rows of [
    [],
    [{ result: null }],
    [{ result: { ...claim, owner: "private payload canary" } }],
    [{ result: { ...claim, generation: 1 } }],
    [{ result: { ...claim, generation: "0" } }],
  ]) {
    await assert.rejects(ledger(rows).claim(operation, owner), rejected);
  }
  for (const result of [
    { id: request, fresh: "private payload canary" },
    { id: attempt, fresh: true },
  ]) {
    await assert.rejects(
      ledger([{ result }]).reserve(claim, attempt, request),
      rejected,
    );
  }
});

test("ledger refuses malformed journal identity, outcomes and mutation flags", async () => {
  const claim = { operation, owner, generation: "3" };
  const trial = { operation, normal_used: 1 };
  const savedAttempt = {
    id: attempt,
    operation,
    action: "create_bucket",
    outcome: "open",
    generation: 1,
  };
  const savedRequest = {
    id: request,
    attempt,
    operation,
    generation: 1,
    mutation: true,
    outcome: "unresolved",
  };
  const read = (result: unknown) =>
    makeLedger({ query: async () => ({ rows: [{ result }] }) }).read(claim);
  for (const result of [
    null,
    { trial, attempts: [], requests: [savedRequest] },
    { trial, attempts: [{ ...savedAttempt, operation: owner }], requests: [] },
    {
      trial,
      attempts: [{ ...savedAttempt, action: "private payload canary" }],
      requests: [],
    },
    {
      trial,
      attempts: [savedAttempt],
      requests: [{ ...savedRequest, generation: "1" }],
    },
    {
      trial,
      attempts: [savedAttempt],
      requests: [{ ...savedRequest, mutation: "false" }],
    },
    {
      trial,
      attempts: [savedAttempt],
      requests: [{ ...savedRequest, mutation: false }],
    },
    {
      trial,
      attempts: [savedAttempt],
      requests: [{ ...savedRequest, outcome: "open" }],
    },
  ]) {
    await assert.rejects(read(result), rejected);
  }
  for (const result of [
    { trial, attempts: [], requests: [] },
    { trial, attempts: [savedAttempt], requests: [savedRequest] },
  ]) {
    assert.deepEqual(await read(result), result);
  }
});

test("ledger does not retry unknown SQL outcomes or expose provider error details", async () => {
  let calls = 0;
  const ledger = makeLedger({
    query: async () => {
      calls++;
      throw Error("private-provider-canary");
    },
  });
  await assert.rejects(
    ledger.reserve(
      { operation: "fixture", owner: "fixture", generation: "1" },
      "attempt",
      "request",
    ),
    (error) =>
      String(error).includes("uncertain") && !String(error).includes("canary"),
  );
  assert.equal(calls, 1);
});
test("ledger returns frozen execution claims and duplicate receipts never authorize a new dispatch", async () => {
  const claim = { operation, owner, generation: "1" };
  const ledger = makeLedger({
    query: async (sql) => ({
      rows: [
        {
          result: sql.includes(".claim(")
            ? claim
            : { id: request, fresh: false },
        },
      ],
    }),
  });
  assert.ok(Object.isFrozen(await ledger.claim(operation, owner)));
  assert.equal((await ledger.reserve(claim, attempt, request)).fresh, false);
});
