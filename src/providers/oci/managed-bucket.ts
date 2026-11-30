import { isBucketName } from "../../../contracts/bucket-review-path.ts";
import { isTeardownRevision } from "../../../contracts/bucket-teardown.ts";
import { isOperationId } from "../../../contracts/history-fields.ts";
import {
  type BucketObservation,
  type BucketProvider,
  type BucketScope,
  type BucketTarget,
  type BucketVerificationObserver,
  privateStandardBucket,
  sameBucketScope,
} from "../../application/bucket-provisioning/contract.ts";
import { bucketConfiguration, isBucketId } from "./bucket-evidence.ts";
import {
  BucketFailure,
  type BucketIntent,
  type boundedObjectSdk,
  bucketClient,
  type ObservedBucket,
} from "./client.ts";

/** A fresh SDK is bound to a single reserved request, the execution signal and optional creation cutoff. */
type OpenManagedSdk = (
  signal: AbortSignal,
  creationDeadline?: number,
) => ReturnType<typeof boundedObjectSdk>;

/** Project only a matching identity and an explicitly verified private Standard configuration. */
function observe(
  bucket: ObservedBucket,
  revision: string,
  target: BucketTarget,
): BucketObservation {
  if (!isTeardownRevision(revision) || bucket?.etag !== revision) {
    throw new BucketFailure("revision");
  }
  if (
    !isBucketId(bucket.id) ||
    bucket.name !== target.name ||
    bucket.namespace !== target.namespace ||
    bucket.compartmentId !== target.compartment ||
    bucket.freeformTags?.["berth-marker"] !== target.instance ||
    bucket.freeformTags?.["berth-operation"] !== target.instance
  )
    throw new BucketFailure("ownership");
  if (bucketConfiguration(bucket) !== "matches")
    throw new BucketFailure("configuration");
  return { ...target, ...privateStandardBucket, id: bucket.id };
}

/** Connect the durable managed provider port to the single-send SDK. Retry and Verify can only read. */
export function managedBucketProvider(
  scope: BucketScope,
  open: OpenManagedSdk,
): {
  provider: BucketProvider;
  verification: BucketVerificationObserver;
} {
  /** Make exactly the reserved SDK request for this immutable scope and marker. */
  async function send(
    action: "create" | "get",
    target: BucketTarget,
    signal: AbortSignal,
    creationDeadline?: number,
  ) {
    if (
      !sameBucketScope(scope, target) ||
      !isBucketName(target.name) ||
      target.name === "." ||
      target.name === ".." ||
      !isOperationId(target.instance)
    ) {
      throw new BucketFailure("invalid-intent");
    }
    signal.throwIfAborted();
    const intent: BucketIntent = {
      operation: target.instance,
      marker: target.instance,
      bucket: target.name,
      namespace: scope.namespace,
      compartment: scope.compartment,
      region: scope.region,
    };
    const sdk = open(signal, creationDeadline);
    try {
      let used = false;
      const client = bucketClient(
        sdk,
        {
          /** Consume the caller's committed reservation with one SDK request. */
          async dispatch(_action, request) {
            signal.throwIfAborted();
            if (used) throw new BucketFailure("budget");
            used = true;
            return request();
          },
        },
        scope.region,
      );
      const { bucket, eTag } = await client[action](intent);
      return observe(bucket, eTag, target);
    } finally {
      sdk.close();
    }
  }

  return {
    provider: {
      /** Bind signing and dispatch to the same cutoff as the committed private Standard plan. */
      create(target, configuration, signal, _dispatch, creationDeadline) {
        if (
          configuration.access !== privateStandardBucket.access ||
          configuration.tier !== privateStandardBucket.tier ||
          creationDeadline === undefined ||
          !Number.isFinite(creationDeadline) ||
          creationDeadline <= performance.now()
        ) {
          throw new BucketFailure("invalid-intent");
        }
        return send("create", target, signal, creationDeadline);
      },
      /** Read only the exact owned instance in the reserved scope. */
      get(target, signal) {
        return send("get", target, signal);
      },
    },
    /** A qualified signed read supports dated presence evidence for the saved identity. */
    async verification(target, signal) {
      const observation = await send("get", target, signal);
      return {
        kind: "present",
        authority: "authoritative",
        coverage: "complete",
        observation,
        observedAt: new Date().toISOString(),
      };
    },
  };
}
