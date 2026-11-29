import type {
  CreatingResourceState,
  ResourceState,
} from "alchemy/State/ResourceState";
import { type StateService, StateStoreError } from "alchemy/State/State";
import * as Effect from "effect/Effect";

/** Minimal parameterized SQL port; caller owns connection and query timeouts. */
export interface StateDatabase {
  /** Executes one guarded statement; never logs credentials or provider errors. */
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}
/** Immutable identity of one execution, not transferable to a fresh invocation. */
export interface StateClaim {
  readonly owner: string;
  readonly generation: string;
}
const stack = "berth-fenced-trial";
const stage = "probe";

/** The fenced probe admits two fixed marker values and no other properties. */
function probeMarker(value: unknown): value is { marker: "first" | "second" } {
  return (
    probeRecord(value) &&
    Object.keys(value).length === 1 &&
    (value.marker === "first" || value.marker === "second")
  );
}

/** PostgreSQL JSON objects are plain records. */
function probeRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

const probeKeys = new Set([
  "resourceType",
  "namespace",
  "fqn",
  "logicalId",
  "instanceId",
  "providerVersion",
  "status",
  "downstream",
  "bindings",
  "props",
  "attr",
  "old",
  "kind",
  "removalPolicy",
  "providerMode",
]);

/** An updating resource may retain just the previous props, bindings and attributes. */
function probePredecessor(value: unknown, depth: number) {
  if (depth > 4 || !probeRecord(value)) return undefined;
  if (
    Object.keys(value).length === 3 &&
    probeMarker(value.props) &&
    probeMarker(value.attr) &&
    Array.isArray(value.bindings) &&
    value.bindings.length === 0
  )
    return { props: value.props, bindings: [], attr: value.attr };
  const old = probeResource(value, depth);
  if (!old?.props || !old.attr) return undefined;
  return { ...old, props: old.props, attr: old.attr };
}

/** Validate the bounded Alchemy checkpoint before the engine can consume it. */
function probeResource(value: unknown, depth = 0): ResourceState | undefined {
  if (
    depth > 4 ||
    !probeRecord(value) ||
    Object.keys(value).some((key) => !probeKeys.has(key)) ||
    value.resourceType !== "Berth.FencedProbe" ||
    value.namespace != null ||
    value.fqn !== "synthetic" ||
    value.logicalId !== "synthetic" ||
    typeof value.instanceId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.instanceId) ||
    value.providerVersion !== 1 ||
    !Array.isArray(value.downstream) ||
    value.downstream.length !== 0 ||
    !Array.isArray(value.bindings) ||
    value.bindings.length !== 0 ||
    (value.props != null && !probeMarker(value.props)) ||
    (value.attr != null && !probeMarker(value.attr)) ||
    (value.kind !== undefined && value.kind !== "resource") ||
    (value.removalPolicy !== undefined && value.removalPolicy !== "destroy") ||
    (value.providerMode !== undefined && value.providerMode !== "live") ||
    (Object.hasOwn(value, "old") && value.status !== "updating")
  )
    return undefined;

  const { status, props, attr } = value;
  const base = {
    resourceType: value.resourceType,
    namespace: undefined,
    fqn: value.fqn,
    logicalId: value.logicalId,
    instanceId: value.instanceId,
    providerVersion: value.providerVersion,
    downstream: [],
    bindings: [],
    ...(value.kind && { kind: value.kind }),
    ...(value.removalPolicy && { removalPolicy: value.removalPolicy }),
    ...(value.providerMode && { providerMode: value.providerMode }),
  } satisfies Omit<CreatingResourceState, "status" | "props">;
  if (status === "deleting")
    return {
      ...base,
      status,
      attr: attr ?? undefined,
      ...(props && { props }),
    };
  if (!props) return undefined;
  if (status === "creating")
    return { ...base, status, props, ...(attr && { attr }) };
  if (status === "updating") {
    const old = probePredecessor(value.old, depth + 1);
    if (!old) return undefined;
    return {
      ...base,
      status,
      props,
      ...(attr && { attr }),
      old,
    };
  }
  if ((status === "created" || status === "updated") && attr)
    return { ...base, status, props, attr };
  return undefined;
}

/** The only supported snapshot keys are the resource and its fixed stack output. */
function decodeSnapshot(value: unknown) {
  if (
    !probeRecord(value) ||
    Object.keys(value).some((key) => key !== "synthetic" && key !== "$output")
  )
    return undefined;
  const synthetic = probeResource(value.synthetic);
  const output = value.$output;
  if (
    (Object.hasOwn(value, "synthetic") && !synthetic) ||
    (Object.hasOwn(value, "$output") &&
      !probeMarker(output) &&
      (!probeRecord(output) || Object.keys(output).length !== 0))
  )
    return undefined;
  return {
    ...(synthetic && { synthetic }),
    ...(output !== undefined && { $output: output }),
  };
}

/**
 * Explicit acquisition, never invoked by state operations or on their failure.
 * A fresh process must use a fresh UUID. Repeating its own uncertain acquisition
 * can observe the same active generation without extending its lifetime.
 */
export async function claimState(
  db: StateDatabase,
  owner: string,
  ttlSeconds = 30,
): Promise<StateClaim> {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
      owner,
    ) ||
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    ttlSeconds > 60
  )
    throw Error("Invalid state claim");
  try {
    const result = await db.query(
      "SELECT berth_state.claim($1::uuid,$2::integer) AS claim",
      [owner, ttlSeconds],
    );
    const claim = result.rows[0]?.claim;
    if (
      !claim ||
      typeof claim !== "object" ||
      !("owner" in claim) ||
      !("generation" in claim) ||
      claim.owner !== owner ||
      typeof claim.generation !== "string" ||
      !/^\d+$/.test(claim.generation)
    )
      throw Error();
    return Object.freeze({ owner, generation: claim.generation });
  } catch {
    throw Error("State claim unavailable; reconcile before a new execution");
  }
}

/** Reject unsupported stack/stage/FQN before dispatch; this adapter is trial-only. */
function target(request: { stack: string; stage?: string; fqn?: string }) {
  if (
    request.stack !== stack ||
    (request.stage !== undefined && request.stage !== stage) ||
    (request.fqn !== undefined && request.fqn !== "synthetic")
  )
    throw Error("Unsupported trial state target");
}

/**
 * Bind every read/write to a captured generation. No DDL, retries, lock session,
 * credential persistence or reacquisition. SQL performs the authoritative payload
 * checks and holds ownership through commit. Schema version is pinned by bootstrap.
 */
export function makeFencedState(db: StateDatabase, claim: StateClaim) {
  const owner = claim.owner;
  const generation = claim.generation;
  /** Map any SQL/transport failure to a fixed safe error; an unknown commit stays uncertain. */
  const call = (op: string, key: string | null = null, value: unknown = null) =>
    Effect.tryPromise({
      try: async () => {
        const result = await db.query(
          "SELECT berth_state.access($1::uuid,$2::bigint,$3::text,$4::text,$5::jsonb) AS result",
          [
            owner,
            generation,
            op,
            key,
            value === null ? null : JSON.stringify(value),
          ],
        );
        const row = result.rows[0];
        const acknowledged =
          result.rows.length === 1 &&
          probeRecord(row) &&
          Object.keys(row).length === 1 &&
          Object.hasOwn(row, "result");
        const data = acknowledged ? row.result : undefined;
        if (op !== "snapshot" && data !== null) throw Error();
        return data;
      },
      catch: () =>
        new StateStoreError({
          message:
            "State operation rejected or outcome uncertain; reconcile without retry",
        }),
    });
  /** Read the bounded SQL snapshot under the same generation guard as writes. */
  const snapshot = () =>
    call("snapshot").pipe(
      Effect.flatMap((result) => {
        const decoded = decodeSnapshot(result);
        return decoded
          ? Effect.succeed(decoded)
          : Effect.fail(
              new StateStoreError({
                message:
                  "Invalid fenced state snapshot; reconcile without retry",
              }),
            );
      }),
    );
  /** Convert synchronous target/payload errors into the adapter's safe typed failure. */
  const checked = <A>(
    request: { stack: string; stage?: string; fqn?: string },
    work: () => Effect.Effect<A, StateStoreError>,
  ) =>
    Effect.suspend(() => {
      try {
        target(request);
        return work();
      } catch {
        return Effect.fail(
          new StateStoreError({ message: "Unsupported trial state target" }),
        );
      }
    });
  const state: StateService = {
    id: "berth-fenced-postgres",
    getVersion: () => Effect.succeed(1),
    listStacks: () =>
      snapshot().pipe(
        Effect.map((rows) => (Object.keys(rows).length ? [stack] : [])),
      ),
    listStages: (name) =>
      checked({ stack: name }, () =>
        snapshot().pipe(
          Effect.map((rows) => (Object.keys(rows).length ? [stage] : [])),
        ),
      ),
    get: (request) =>
      checked(request, () =>
        snapshot().pipe(Effect.map((rows) => rows.synthetic)),
      ),
    getReplacedResources: (request) =>
      checked(request, () => snapshot().pipe(Effect.as([]))),
    set: (request) =>
      checked(request, () =>
        call("set", request.fqn, request.value).pipe(Effect.as(request.value)),
      ),
    delete: (request) =>
      checked(request, () => call("delete", request.fqn).pipe(Effect.asVoid)),
    deleteStack: (request) =>
      checked(request, () => call("clear").pipe(Effect.asVoid)),
    list: (request) =>
      checked(request, () =>
        snapshot().pipe(
          Effect.map((rows) =>
            Object.keys(rows).filter((key) => key !== "$output"),
          ),
        ),
      ),
    getOutput: (request) =>
      checked(request, () =>
        snapshot().pipe(Effect.map((rows) => rows.$output)),
      ),
    setOutput: (request) =>
      checked(request, () =>
        call("output", null, request.value).pipe(Effect.as(request.value)),
      ),
  };
  return {
    state,
    /** Extend only a still-live claim; expired claims remain permanently retired. */
    renew: () => call("renew").pipe(Effect.asVoid),
    /** Release execution ownership without deleting state or resetting generation history. */
    release: () => call("release").pipe(Effect.asVoid),
  };
}
