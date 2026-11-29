import { isBucketName } from "../../../contracts/bucket-review-path.ts";
import { isTeardownRevision } from "../../../contracts/bucket-teardown.ts";
import { isOperationId } from "../../../contracts/history-fields.ts";
import { isBucketId } from "../../../contracts/oci-bucket-identity.ts";
import {
  type BucketScope,
  type BucketTarget,
  sameBucketScope,
} from "../../application/bucket-provisioning/contract.ts";
import type {
  TeardownObservation,
  TeardownProvider,
} from "../../application/bucket-provisioning/teardown.ts";
import {
  BucketFailure,
  type BucketIntent,
  noListedPrefixes,
  type ObjectSdk,
  objectClient,
} from "./client.ts";

/** Refuse untyped entries and require a terminal page before asserting emptiness. */
function contents(
  items: unknown,
  knownItem: (value: Record<string, unknown>) => boolean,
  partial: boolean,
): TeardownObservation {
  if (
    !Array.isArray(items) ||
    items.some((item) => !item || typeof item !== "object" || !knownItem(item))
  ) {
    return { kind: "incomplete" };
  }
  if (items.length) return { kind: "nonempty" };
  return { kind: partial ? "incomplete" : "empty" };
}

/** Require an explicit provider value before interpreting a listed object, version or upload. */
function hasText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** The saved instance marker and the provider bucket ID must both match at the inspected revision. */
async function identity(
  client: ReturnType<typeof objectClient>,
  intent: BucketIntent,
  target: BucketTarget,
  id: string,
): Promise<TeardownObservation> {
  const { bucket, eTag } = await client.bucket.get(intent, true);
  if (
    !bucket ||
    !isTeardownRevision(eTag) ||
    bucket.etag !== eTag ||
    bucket.id !== id ||
    bucket.name !== target.name ||
    bucket.namespace !== target.namespace ||
    bucket.compartmentId !== target.compartment ||
    bucket.freeformTags?.["berth-marker"] !== target.instance ||
    !hasText(bucket.publicAccessType) ||
    !hasText(bucket.storageTier)
  ) {
    return { kind: "changed" };
  }
  return {
    kind: "identified",
    bucket: {
      ...target,
      id,
      access: bucket.publicAccessType,
      tier: bucket.storageTier,
    },
    revision: eTag,
  };
}

/** A precondition or conflict is definitive. All other responses preserve the possible mutation. */
async function conditionalDelete(
  client: ReturnType<typeof objectClient>,
  intent: BucketIntent,
  revision: string,
): Promise<TeardownObservation> {
  try {
    await client.bucket.remove(intent, revision);
    return { kind: "deleted" };
  } catch (error) {
    if (error instanceof BucketFailure) {
      if (error.code === "precondition") return { kind: "changed" };
      if (error.code === "collision") return { kind: "rejected" };
    }
    throw error;
  }
}

/**
 * Supply an OCI SDK bound to the execution signal, restricted signer and single-send transport.
 * The executor calls this port once per durable reservation and carries the acknowledged
 * DELETE revision into its authorized absence check. Each call closes the fresh SDK.
 */
export function managedBucketTeardown(
  scope: BucketScope,
  open: (signal: AbortSignal) => ObjectSdk & { close(): void },
): TeardownProvider {
  return async (step, target, providerId, revision, signal) => {
    if (
      !sameBucketScope(scope, target) ||
      !isBucketName(target.name) ||
      target.name === "." ||
      target.name === ".." ||
      !isOperationId(target.instance) ||
      !isBucketId(providerId)
    ) {
      throw new BucketFailure("invalid-intent");
    }
    signal.throwIfAborted();
    const sdk = open(signal);
    try {
      let used = false;
      const client = objectClient(
        sdk,
        {
          /** Consume the invocation's committed reservation before one SDK call. */
          async dispatch(_action, send) {
            signal.throwIfAborted();
            if (used) throw new BucketFailure("budget");
            used = true;
            return send();
          },
        },
        target.region,
      );
      const intent = {
        operation: target.instance,
        marker: target.instance,
        bucket: target.name,
        namespace: target.namespace,
        compartment: target.compartment,
        region: target.region,
      };
      switch (step) {
        case "identity":
        case "revision":
          return await identity(client, intent, target, providerId);
        case "objects": {
          const { listObjects } = await client.list(intent, true);
          return contents(
            listObjects?.objects,
            (item) => hasText(item.name),
            !noListedPrefixes(listObjects?.prefixes) ||
              listObjects?.nextStartWith !== undefined,
          );
        }
        case "versions": {
          const page = await client.versions(intent, true);
          return contents(
            page.objectVersionCollection?.items,
            (item) =>
              hasText(item.name) &&
              hasText(item.versionId) &&
              typeof item.isDeleteMarker === "boolean",
            page.opcNextPage !== undefined ||
              !noListedPrefixes(page.objectVersionCollection?.prefixes),
          );
        }
        case "uploads": {
          const page = await client.uploads(intent, true);
          return contents(
            page.items,
            (item) =>
              item.namespace === target.namespace &&
              item.bucket === target.name &&
              hasText(item.object) &&
              hasText(item.uploadId),
            page.opcNextPage !== undefined,
          );
        }
        case "delete":
          if (!isTeardownRevision(revision))
            throw new BucketFailure("revision");
          return await conditionalDelete(client, intent, revision);
        case "absence": {
          if (!isTeardownRevision(revision))
            throw new BucketFailure("revision");
          const page = await client.bucket.list(intent, true);
          if (
            page.opcNextPage !== undefined ||
            !Array.isArray(page.items) ||
            page.items.length > 2 ||
            page.items.some(
              (item) =>
                !item ||
                !isBucketName(item.name) ||
                item.name === target.name ||
                item.compartmentId !== target.compartment ||
                item.namespace !== target.namespace,
            )
          ) {
            return { kind: "incomplete" };
          }
          return { kind: "absent", target, providerId, revision };
        }
      }
    } finally {
      sdk.close();
    }
  };
}
