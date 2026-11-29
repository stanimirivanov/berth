import { randomUUID } from "node:crypto";
import { type BucketAttributes, makeBucket } from "../providers/oci/bucket.ts";
import {
  BucketFailure,
  type BucketObservation,
  type BudgetedDispatcher,
  bucketClient,
  noListedPrefixes,
  noMultipartUploads,
  type ObjectSdk,
  objectClient,
} from "../providers/oci/client.ts";
import { makeTrialObject, probeIntent } from "../providers/oci/trial-object.ts";
import type { UsageTransport } from "../providers/oci/usage.ts";
import {
  phaseForSnapshot,
  planReconciliation,
  successfulBucketDelete,
  timing,
} from "./executor-decisions.ts";
import { bucketLifecycle } from "./executor-resources.ts";
import { type ExecutionSnapshot, executorStore } from "./executor-store.ts";
import {
  isMutationAction,
  type LedgerDatabase,
  makeLedger,
  type TrialAction,
} from "./ledger.ts";
import { collectUsage, usageStore } from "./warnings.ts";

export { nextPhase, timing } from "./executor-decisions.ts";

/** Optional inventory capability and the observations captured during this claim. */
interface InventoryEvidence {
  identityRequest?: string;
  listingRequest?: string;
  deletionTarget?: BucketAttributes;
  deletionRequest?: string;
}

/** One explicit operation; SDK is injected, and must use the supplied deadline AbortSignal. */
export interface ExecutorOptions {
  operation: string;
  delivery: string;
  expiresAt: number;
  now?: () => number;
  /** Shared hosting deadline can shorten, never extend, the per-step work window. */
  deadlineAt?: number;
  /** Optional until the real OCI composition is enabled; omission yields no usage evidence. */
  usage?: UsageTransport;
  /** Transfer one client to this step, including disposal if the client exposes close. */
  sdk: (
    signal: AbortSignal,
    session: {
      claim: import("./ledger.ts").LedgerClaim;
      creationDeadline: number;
      snapshot: ExecutionSnapshot;
      store: ReturnType<typeof executorStore>;
    },
  ) => ObjectSdk & { close?: () => void | Promise<void> };
}

/**
 * One bounded scheduled step using real ledger fencing and the narrow providers.
 * Every callback is reserved before send. Unknown writes are never replayed or
 * cleared by lease expiry; absence cannot resolve a possibly late create/upload.
 */
export async function runExecutor(
  db: LedgerDatabase,
  options: ExecutorOptions,
) {
  const clock = options.now ?? Date.now;
  if (
    clock() >= options.expiresAt ||
    (options.deadlineAt !== undefined &&
      (!Number.isFinite(options.deadlineAt) || clock() >= options.deadlineAt))
  )
    return { phase: "expired" };
  const store = executorStore(db),
    ledger = makeLedger(db);
  const opened = await store.open(
    options.operation,
    randomUUID(),
    options.delivery,
  );
  if (opened.kind !== "claimed") {
    if (
      opened.kind === "terminal" &&
      (await store.inventoryEnabled().catch(() => false))
    )
      await store.publishInventory(options.operation).catch(() => undefined);
    return { phase: opened.kind };
  }
  const { claim } = opened;
  let snapshot = opened.snapshot;
  const start = Date.parse(snapshot.trial.started_at),
    expires = Date.parse(snapshot.trial.expires_at),
    deadline = Math.min(
      clock() + timing.invocationMs,
      expires,
      options.deadlineAt ?? Infinity,
    );
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Math.max(0, deadline - clock()),
  );
  timer.unref();

  /** SQL is authoritative even after local clock checks; renewal never revives an expired owner. */
  async function guard(action: TrialAction) {
    const now = clock();
    if (controller.signal.aborted || now >= deadline || now >= expires)
      throw new BucketFailure("budget");
    if (
      (action === "create_bucket" || action === "put_object") &&
      (snapshot.failed ||
        snapshot.cleanup_requested ||
        snapshot.phase === "cleanup" ||
        now >= start + timing.creationMs)
    )
      throw new BucketFailure("budget");
    if (
      action === "monitor" &&
      (now >= start + timing.cleanupMs ||
        !(await usageStore(db).allowed(claim)))
    )
      throw new BucketFailure("budget");
    await ledger.renew(claim);
    if (action === "monitor" && !(await usageStore(db).allowed(claim)))
      throw new BucketFailure("budget");
    if (
      controller.signal.aborted ||
      clock() >= deadline ||
      clock() >= expires ||
      (action === "monitor" && clock() >= start + timing.cleanupMs) ||
      ((action === "create_bucket" || action === "put_object") &&
        clock() >= start + timing.creationMs)
    )
      throw new BucketFailure("budget");
  }

  /** Re-read the persisted request journal under the captured generation. */
  const journal = () => ledger.read(claim);

  /** Stable open inspection/invocation attempts are resumed; each mutation gets one bounded attempt. */
  async function attempt(action: TrialAction) {
    const j = await journal();
    const old = j.attempts.find(
      (a) =>
        a.action === action &&
        a.outcome === "open" &&
        !isMutationAction(action),
    );
    return old?.id ?? (await ledger.begin(claim, randomUUID(), action));
  }

  let inventory: InventoryEvidence | undefined;

  /** Preserve the identity-bearing response after the provider validates it. */
  async function recordInventoryPresence(bucket: BucketAttributes) {
    if (!inventory?.identityRequest) return;
    try {
      await store.inventoryPresence(claim, inventory.identityRequest, bucket);
    } catch {
      /* The verified lifecycle checkpoint remains independent of inventory. */
    }
  }

  /** Evidence recording is supplementary to the already authorized cleanup. */
  async function recordInventoryDelete(
    request: string,
    bucket: BucketAttributes,
    listing: string | null,
  ) {
    try {
      await store.inventoryReceipt(claim, request, bucket, listing);
    } catch {
      /* Keep the ledger reservation and let the existing cleanup guards decide dispatch. */
    }
  }

  const dispatcher: BudgetedDispatcher & {
    dispatch<T>(
      action: TrialAction,
      send: () => Promise<T>,
      observation?: BucketObservation,
    ): Promise<T>;
  } = {
    /** Preserve raw transport outcome only long enough to settle definite responses; never log it. */
    async dispatch<T>(
      action: TrialAction,
      send: () => Promise<T>,
      observation?: BucketObservation,
    ): Promise<T> {
      await guard(action);
      const id = await attempt(action),
        request = randomUUID();
      const reservation = await ledger.reserve(claim, id, request);
      if (!reservation.fresh) throw new BucketFailure("budget");
      const mutation = isMutationAction(action);
      let started = false;
      try {
        if (action === "delete_bucket" && inventory?.deletionTarget) {
          await recordInventoryDelete(request, inventory.deletionTarget, null);
          inventory.deletionRequest = request;
        }
        await guard(action);
        if (
          opened.snapshot.retrySource &&
          (action === "create_bucket" || action === "put_object")
        ) {
          await store.confirmRetryDispatch(claim, request);
          if (
            controller.signal.aborted ||
            clock() >= Math.min(deadline, start + timing.creationMs)
          )
            throw new BucketFailure("budget");
        }
        started = true;
        const result = await send();
        await ledger.settle(claim, request, "succeeded", "provider-response");
        if (inventory) {
          if (observation === "bucket-list" && action === "inspect_cleanup")
            inventory.listingRequest = request;
          if (observation === "bucket-identity")
            inventory.identityRequest = request;
        }
        if (mutation) await ledger.end(claim, id, "succeeded");
        return result;
      } catch (error) {
        const status =
          error && typeof error === "object" && "statusCode" in error
            ? error.statusCode
            : undefined;
        if (
          !started ||
          !mutation ||
          [400, 401, 403, 409, 412].includes(Number(status))
        ) {
          await ledger.settle(
            claim,
            request,
            "rejected",
            started ? "provider-response" : "not-dispatched",
          );
          if (mutation) await ledger.end(claim, id, "failed");
        }
        throw error;
      }
    },
  };
  let sdk: ReturnType<ExecutorOptions["sdk"]> | undefined;
  try {
    if (expires !== options.expiresAt || expires - start !== timing.expiryMs)
      throw Error("Window mismatch");
    await guard("invoke");
    const invoked = await attempt("invoke");
    const invocation = await ledger.reserve(
      claim,
      invoked,
      options.delivery.slice(0, 8) +
        "-" +
        options.delivery.slice(8, 12) +
        "-" +
        options.delivery.slice(12, 16) +
        "-" +
        options.delivery.slice(16, 20) +
        "-" +
        options.delivery.slice(20, 32),
    );
    if (!invocation.fresh) return { phase: "duplicate" };
    await ledger.settle(claim, invocation.id, "succeeded", "provider-response");
    sdk = options.sdk(controller.signal, {
      claim,
      snapshot,
      store,
      creationDeadline: start + timing.creationMs,
    });
    const client = bucketClient(sdk, dispatcher, snapshot.trial.region),
      objects = objectClient(sdk, dispatcher, snapshot.trial.region);
    const { retrySource, retryBucket } = snapshot;
    const intent = {
      operation: options.operation,
      ...(retrySource ? { retrySource } : {}),
      ...(retryBucket ? { retainedBucket: retryBucket } : {}),
      marker: snapshot.trial.marker,
      bucket: snapshot.trial.bucket,
      compartment: snapshot.trial.compartment,
      namespace: snapshot.trial.namespace,
      region: snapshot.trial.region,
    };

    /** Reconcile only positively observed ownership or a deletion's authenticated absence. */
    async function reconcile() {
      const plan = planReconciliation(
        await journal(),
        snapshot.bucket !== null,
      );
      for (const id of plan.interruptedReads)
        await ledger.settle(claim, id, "rejected", "read-only-interruption");
      if (plan.recoverBucket) {
        const observed = await client.get(intent, true);
        const candidate: BucketAttributes = {
          id: observed.bucket.id ?? "",
          etag: observed.eTag,
          operation: intent.operation,
          marker: intent.marker,
        };
        const confirmed = await makeBucket(intent, client).read(
          candidate,
          true,
        );
        if (!confirmed) throw Error("Unresolved");
        await recordInventoryPresence(confirmed);
        await store.access(claim, "bucket", confirmed);
        snapshot = await store.snapshot(claim);
      }
      for (const { id, attempt, action } of plan.pendingMutations) {
        if (action === "create_bucket") {
          if (!snapshot.bucket) throw Error("Unresolved");
        } else if (action === "put_object") {
          if (!snapshot.bucket) throw Error("Unresolved");
          let resolved = false;
          await makeTrialObject(
            {
              intent: probeIntent(intent),
              bucket: snapshot.bucket,
              pending: true,
              ...(snapshot.receipt ? { receipt: snapshot.receipt } : {}),
            },
            objects,
            {
              saveIntent: async () => {
                throw Error("Replay blocked");
              },
              saveReceipt: async (receipt) => {
                await store.access(claim, "receipt", receipt);
              },
            },
          ).remove(async () => {
            await ledger.settle(claim, id, "succeeded", "reconciled-provider");
            await ledger.end(claim, attempt, "succeeded");
            resolved = true;
          });
          if (!resolved) throw Error("Unresolved");
          await store.access(claim, "object-removed");
          continue;
        } else if (action === "delete_object") {
          if (
            !snapshot.bucket ||
            !(await makeBucket(intent, client).read(snapshot.bucket, true))
          )
            throw Error("Unresolved");
          const listing = (await objects.list(intent, true)).listObjects,
            versions = await objects.versions(intent, true);
          const history = versions.objectVersionCollection;
          if (
            !Array.isArray(listing?.objects) ||
            listing.objects.length ||
            listing.nextStartWith !== undefined ||
            !noListedPrefixes(listing.prefixes) ||
            !Array.isArray(history?.items) ||
            history.items.length ||
            !noListedPrefixes(history.prefixes) ||
            versions.opcNextPage !== undefined
          )
            throw Error("Unresolved");
          if (!noMultipartUploads(await objects.uploads(intent, true)))
            throw Error("Unresolved");
          await store.access(claim, "object-removed");
        } else if (action === "delete_bucket") {
          const listing = await client.list(intent, true);
          if (
            !Array.isArray(listing.items) ||
            listing.items.length ||
            listing.opcNextPage !== undefined
          )
            throw Error("Unresolved");
          if (inventory?.listingRequest && snapshot.bucket)
            await recordInventoryDelete(
              id,
              snapshot.bucket,
              inventory.listingRequest,
            );
        } else throw Error("Unresolved");
        await ledger.settle(claim, id, "succeeded", "reconciled-provider");
        await ledger.end(claim, attempt, "succeeded");
      }
      snapshot = await store.snapshot(claim);
    }

    try {
      if (await store.inventoryEnabled()) inventory = {};
    } catch {
      /* A missing evidence capability cannot stop protected recovery. */
    }
    await reconcile();

    const phase = phaseForSnapshot(snapshot, start, clock());
    if (phase === "expired") return { phase };
    if (phase === "bucket") {
      await bucketLifecycle(
        store,
        claim,
        intent,
        client,
        false,
        undefined,
        recordInventoryPresence,
      );
      await store.access(claim, "phase", "object");
      return { phase: "object" };
    }
    if (phase === "object") {
      if (!snapshot.bucket) throw Error("Missing bucket");
      await makeTrialObject(
        {
          intent: probeIntent(intent),
          bucket: snapshot.bucket,
          pending: snapshot.pending_upload,
          ...(snapshot.receipt ? { receipt: snapshot.receipt } : {}),
        },
        objects,
        {
          saveIntent: async () => {
            await store.access(claim, "pending-upload");
          },
          saveReceipt: async (receipt) => {
            await store.access(claim, "receipt", receipt);
          },
        },
      ).upload();
      if (options.usage) {
        await usageStore(db).uploaded(claim);
        await store.access(claim, "phase", "observe");
        return { phase: "observe" };
      }
      await store.access(claim, "phase", "cleanup");
      return { phase: "cleanup" };
    }
    if (phase === "observe") {
      if (options.usage)
        await collectUsage(
          db,
          claim,
          options.usage,
          (send) => dispatcher.dispatch("monitor", send),
          AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(
              Math.max(
                1,
                Math.min(
                  timing.invocationMs,
                  start + timing.cleanupMs - clock(),
                ),
              ),
            ),
          ]),
          clock,
        );
      return { phase };
    }
    if (options.usage) await usageStore(db).close(claim);
    await store.access(claim, "phase", "cleanup");
    snapshot.phase = "cleanup";
    if (snapshot.bucket) {
      if (!snapshot.object_removed) {
        await makeTrialObject(
          {
            intent: probeIntent(intent),
            bucket: snapshot.bucket,
            pending: snapshot.pending_upload,
            ...(snapshot.receipt ? { receipt: snapshot.receipt } : {}),
          },
          objects,
          {
            saveIntent: async () => {
              throw Error("Cleanup cannot upload");
            },
            saveReceipt: async (receipt) => {
              await store.access(claim, "receipt", receipt);
            },
          },
        ).remove();
        await store.access(claim, "object-removed");
      }
      if (!retryBucket)
        await bucketLifecycle(store, claim, intent, client, true, {
          /** Retain the freshly verified revision for the subsequent budgeted dispatch. */
          preparing(bucket) {
            if (inventory) inventory.deletionTarget = bucket;
          },
          /** Record only the scoped absence just verified by the provider. */
          async verified() {
            if (!inventory?.listingRequest || !snapshot.bucket) return;
            const previous =
              inventory.deletionRequest ??
              (await journal()
                .then(successfulBucketDelete)
                .catch(() => undefined));
            if (previous)
              await recordInventoryDelete(
                previous,
                inventory.deletionTarget ?? snapshot.bucket,
                inventory.listingRequest,
              );
          },
        });
    } else {
      const listing = await client.list(intent, true);
      if (
        !Array.isArray(listing.items) ||
        listing.items.length ||
        listing.opcNextPage !== undefined
      )
        throw Error("Unexpected resources");
    }
    const j = await journal();
    if (j.requests.some((r) => r.outcome === "unresolved"))
      throw Error("Unresolved");
    for (const a of j.attempts.filter((a) => a.outcome === "open"))
      await ledger.end(claim, a.id, "succeeded");
    if (retryBucket) await store.finishRetainedRetry(claim);
    else
      await ledger.finish(
        claim,
        snapshot.failed || !snapshot.receipt ? "failed" : "succeeded",
      );
    return { phase: "terminal" };
  } catch {
    try {
      await store.access(claim, "failed");
      await store.access(
        claim,
        "reason",
        controller.signal.aborted || clock() >= deadline
          ? "deadline"
          : "unresolved-provider-call",
      );
      await ledger.finish(claim, "needs-reconciliation");
    } catch {
      /* The captured lease may be lost; durable pending requests remain untouched. */
    }
    return { phase: "needs-reconciliation" };
  } finally {
    clearTimeout(timer);
    controller.abort();
    try {
      void Promise.resolve(sdk?.close?.()).catch(() => undefined);
    } catch {
      /* SDK disposal is independent of ledger release and inventory publication. */
    }
    try {
      await ledger.release(claim);
    } catch {
      /* A terminal outcome or lost lease cannot be reacquired here. */
    }
    if (inventory) {
      try {
        await store.publishInventory(claim.operation);
      } catch {
        /* The provider evidence is already queued. Do not interrupt protected cleanup. */
      }
    }
  }
}
