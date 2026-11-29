import { apply, Plan, Stack, Stage } from "alchemy";
import type { StackSpec } from "alchemy/Stack";
import { State, type StateService, StateStoreError } from "alchemy/State/State";
import * as Effect from "effect/Effect";
import {
  type BucketAttributes,
  type BucketDeletionEvidence,
  bucketProvider,
  OciBucket,
} from "../providers/oci/bucket.ts";
import type { BucketClient, BucketIntent } from "../providers/oci/client.ts";
import type { executorStore } from "./executor-store.ts";
import type { LedgerClaim } from "./ledger.ts";

/** Actual Alchemy plan/apply against a single bucket state fenced by the ledger generation. */
export async function bucketLifecycle(
  store: ReturnType<typeof executorStore>,
  claim: LedgerClaim,
  intent: BucketIntent,
  client: BucketClient,
  destroy = false,
  deletion?: BucketDeletionEvidence,
  presence?: (bucket: BucketAttributes) => Promise<void>,
) {
  /** No reacquisition or cached state: every persistent operation crosses the SQL fence. */
  const call = <T>(work: () => Promise<T>) =>
    Effect.tryPromise({
      try: work,
      catch: () =>
        new StateStoreError({ message: "Executor state unavailable" }),
    });
  const stack: StackSpec = {
    name: "berth-oci-trial",
    stage: claim.operation,
    resources: {},
    bindings: {},
    actions: {},
    output: {},
  };
  /** Refuse another engine target even if a caller supplies well-formed state. */
  const target = (request: { stack: string; stage?: string; fqn?: string }) => {
    if (
      request.stack !== stack.name ||
      (request.stage !== undefined && request.stage !== stack.stage) ||
      (request.fqn !== undefined && request.fqn !== "bucket")
    )
      throw Error("State target rejected");
  };
  const get = () => call(() => store.bucketState(claim, intent.marker));
  const state: StateService = {
    id: "berth-executor-fenced",
    getVersion: () => Effect.succeed(1),
    listStacks: () => get().pipe(Effect.map((s) => (s ? [stack.name] : []))),
    listStages: (name) => {
      target({ stack: name });
      return get().pipe(Effect.map((s) => (s ? [stack.stage] : [])));
    },
    get: (r) => {
      target(r);
      return get().pipe(Effect.map((s) => s ?? undefined));
    },
    getReplacedResources: (r) => {
      target(r);
      return get().pipe(Effect.as([]));
    },
    set: (r) => {
      target(r);
      return call(() => store.access(claim, "set-state", r.value)).pipe(
        Effect.as(r.value),
      );
    },
    delete: (r) => {
      target(r);
      return call(() => store.access(claim, "delete-state")).pipe(
        Effect.asVoid,
      );
    },
    deleteStack: (r) => {
      target(r);
      return call(() => store.access(claim, "delete-state")).pipe(
        Effect.asVoid,
      );
    },
    list: (r) => {
      target(r);
      return get().pipe(Effect.map((s) => (s ? ["bucket"] : [])));
    },
    getOutput: (r) => {
      target(r);
      return get().pipe(Effect.as({}));
    },
    setOutput: (r) => {
      target(r);
      if (JSON.stringify(r.value) !== "{}") throw Error("Output rejected");
      return get().pipe(Effect.as(r.value));
    },
  };
  const program = Effect.gen(function* () {
    if (destroy) {
      yield* apply(
        yield* Plan.destroy({ name: stack.name, stage: stack.stage }),
      );
      return;
    }
    yield* OciBucket("bucket", { operation: claim.operation });
    yield* apply(yield* Plan.make(stack));
  }).pipe(
    Effect.provide(bucketProvider(intent, client, destroy, deletion)),
    Effect.provideService(State, Effect.succeed(state)),
    Effect.provideService(Stack, stack),
    Effect.provideService(Stage, stack.stage),
  );
  await Effect.runPromise(program);
  if (!destroy) {
    const row = await store.bucketState(claim, intent.marker);
    const attributes = row?.attr;
    if (!attributes) throw Error("Missing bucket identity");
    await presence?.(attributes);
    await store.access(claim, "bucket", attributes);
  }
}
