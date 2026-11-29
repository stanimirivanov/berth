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

test("fenced updating state accepts Alchemy's closed predecessor fragment", async () => {
  const old = {
    props: { marker: "first" },
    bindings: [],
    attr: { marker: "first" },
  };
  const saved = {
    resourceType: "Berth.FencedProbe",
    fqn: "synthetic",
    logicalId: "synthetic",
    instanceId: "fixture",
    providerVersion: 1,
    status: "updating",
    downstream: [],
    bindings: [],
    props: { marker: "second" },
    old,
  };
  const claim = {
    owner: "00000000-0000-4000-8000-000000000001",
    generation: "1",
  };
  const request = {
    stack: "berth-fenced-trial",
    stage: "probe",
    fqn: "synthetic",
  };
  const state = (previous: unknown) =>
    makeFencedState(
      {
        query: async () => ({
          rows: [{ result: { synthetic: { ...saved, old: previous } } }],
        }),
      },
      claim,
    ).state;
  assert.deepEqual(
    await Effect.runPromiseExit(state(old).get(request)),
    Exit.succeed({ ...saved, namespace: undefined }),
  );
  const previous = {
    resourceType: saved.resourceType,
    fqn: saved.fqn,
    logicalId: saved.logicalId,
    instanceId: saved.instanceId,
    providerVersion: saved.providerVersion,
    status: "created",
    downstream: [],
    ...old,
  };
  assert.deepEqual(
    await Effect.runPromiseExit(state(previous).get(request)),
    Exit.succeed({
      ...saved,
      namespace: undefined,
      old: { ...previous, namespace: undefined },
    }),
  );
  for (const invalid of [
    { ...old, attr: { marker: "private payload canary" } },
    { ...old, extra: "private payload canary" },
  ]) {
    const exit = await Effect.runPromiseExit(state(invalid).get(request));
    assert.ok(Exit.isFailure(exit));
    assert.ok(exit.cause.reasons.some(Cause.isFailReason));
  }
});

test("fenced writes require a single explicit SQL acknowledgement and never retry", async () => {
  const claim = {
    owner: "00000000-0000-4000-8000-000000000001",
    generation: "1",
  };
  const request = {
    stack: "berth-fenced-trial",
    stage: "probe",
    fqn: "synthetic",
  };
  for (const { rows, acknowledged } of [
    { rows: [{ result: null }], acknowledged: true },
    { rows: [] },
    { rows: [{}] },
    { rows: [{ result: null }, { result: null }] },
    { rows: [{ result: null, unexpected: true }] },
    { rows: [{ result: "private payload canary" }] },
  ]) {
    const calls: unknown[] = [];
    const adapter = makeFencedState(
      {
        query: async (_sql, values) => {
          calls.push(values?.[2]);
          return { rows };
        },
      },
      claim,
    );
    const operations = [
      adapter.state.set({
        ...request,
        value: {
          resourceType: "Berth.FencedProbe",
          namespace: undefined,
          fqn: "synthetic",
          logicalId: "synthetic",
          instanceId: "fixture",
          providerVersion: 1,
          status: "creating",
          downstream: [],
          bindings: [],
          props: { marker: "first" },
        },
      }),
      adapter.state.delete(request),
      adapter.state.deleteStack(request),
      adapter.state.setOutput({ ...request, value: { marker: "first" } }),
      adapter.renew(),
      adapter.release(),
    ];
    for (const operation of operations) {
      const exit = await Effect.runPromiseExit(operation);
      if (acknowledged) {
        assert.ok(Exit.isSuccess(exit));
      } else {
        assert.ok(Exit.isFailure(exit));
        const reason = exit.cause.reasons[0];
        assert.ok(reason && Cause.isFailReason(reason));
        assert.ok(reason.error instanceof StateStoreError);
        assert.equal(
          reason.error.message,
          "State operation rejected or outcome uncertain; reconcile without retry",
        );
        assert.equal(reason.error.cause, undefined);
      }
    }
    assert.deepEqual(calls, [
      "set",
      "delete",
      "clear",
      "output",
      "renew",
      "release",
    ]);
  }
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
