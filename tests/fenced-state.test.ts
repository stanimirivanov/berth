import assert from "node:assert/strict";
import test from "node:test";
import { StateStoreError } from "alchemy/State/State";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { claimState, makeFencedState } from "../src/trial/fenced-state.ts";

test("fenced snapshot Exit distinguishes saved or empty state from malformed data", async () => {
  const request = {
    stack: "berth-fenced-trial",
    stage: "probe",
    fqn: "synthetic",
  };
  const claim = {
    owner: "00000000-0000-4000-8000-000000000001",
    generation: "1",
  };
  const saved = {
    resourceType: "Berth.FencedProbe",
    fqn: "synthetic",
    logicalId: "synthetic",
    instanceId: "fixture",
    providerVersion: 1,
    status: "created",
    downstream: [],
    bindings: [],
    props: { marker: "first" },
    attr: { marker: "first" },
  };
  const state = (rows: Record<string, unknown>[]) =>
    makeFencedState({ query: async () => ({ rows }) }, claim).state;

  const empty = state([{ result: {} }]);
  assert.deepEqual(
    await Effect.runPromiseExit(empty.listStacks()),
    Exit.succeed([]),
  );
  assert.deepEqual(
    await Effect.runPromiseExit(empty.get(request)),
    Exit.succeed(undefined),
  );
  for (const rows of [
    [],
    [{ result: null }],
    [{ result: "private payload canary" }],
    [{ result: { synthetic: "private payload canary" } }],
    [
      {
        result: {
          synthetic: { ...saved, attr: { marker: "private payload canary" } },
        },
      },
    ],
    [{ result: { synthetic: { ...saved, status: "updating", old: {} } } }],
    [{ result: { $output: { marker: "private payload canary" } } }],
  ]) {
    const exit = await Effect.runPromiseExit(state(rows).listStacks());
    assert.ok(Exit.isFailure(exit));
    assert.equal(exit.cause.reasons.length, 1);
    const reason = exit.cause.reasons[0];
    assert.ok(reason && Cause.isFailReason(reason));
    assert.ok(reason.error instanceof StateStoreError);
    assert.equal(
      reason.error.message,
      "Invalid fenced state snapshot; reconcile without retry",
    );
    assert.equal(reason.error.cause, undefined);
  }
  const retained = state([
    { result: { synthetic: saved, $output: { marker: "second" } } },
  ]);
  assert.deepEqual(
    await Effect.runPromiseExit(retained.get(request)),
    Exit.succeed({ ...saved, namespace: undefined }),
  );
  assert.deepEqual(
    await Effect.runPromiseExit(retained.getOutput(request)),
    Exit.succeed({ marker: "second" }),
  );
});

test("fenced adapter captures ownership and never reacquires on uncertain writes", async () => {
  const calls: unknown[][] = [];
  const claim = {
    owner: "00000000-0000-4000-8000-000000000001",
    generation: "1",
  };
  const adapter = makeFencedState(
    {
      query: async (_sql, values) => {
        calls.push(values ?? []);
        throw Error("private provider canary");
      },
    },
    claim,
  );
  claim.generation = "2";
  await assert.rejects(
    Effect.runPromise(
      adapter.state.deleteStack({
        stack: "berth-fenced-trial",
        stage: "probe",
      }),
    ),
    (error) =>
      String(error).includes("uncertain") && !String(error).includes("canary"),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[1], "1");
  assert.equal(calls[0]?.[2], "clear");
  await assert.rejects(
    Effect.runPromise(adapter.state.list({ stack: "foreign", stage: "probe" })),
    /Unsupported/,
  );
  assert.equal(calls.length, 1);
});

test("claim validates UUID and TTL before dispatch and sanitizes failures", async () => {
  let calls = 0;
  const db = {
    query: async () => {
      calls++;
      throw Error("private canary");
    },
  };
  await assert.rejects(
    claimState(db, "------------------------------------"),
    /Invalid/,
  );
  await assert.rejects(
    claimState(db, "00000000-0000-4000-8000-000000000001", 61),
    /Invalid/,
  );
  assert.equal(calls, 0);
  await assert.rejects(
    claimState(db, "00000000-0000-4000-8000-000000000001"),
    (error) =>
      String(error).includes("unavailable") &&
      !String(error).includes("canary"),
  );
  assert.equal(calls, 1);
});
