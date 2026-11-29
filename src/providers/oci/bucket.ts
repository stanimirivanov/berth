import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import type { ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { bucketConfiguration, isBucketId } from "./bucket-evidence.ts";
import {
  type BucketClient,
  BucketFailure,
  type BucketIntent,
  createProposal,
  noListedPrefixes,
  noMultipartUploads,
  type ObservedBucket,
} from "./client.ts";

/** Minimal persisted identity, tied to the immutable saved operation and marker. */
export interface BucketAttributes {
  id: string;
  etag: string;
  operation: string;
  marker: string;
}
/** Capture the exact revision used in a conditional delete and verified scoped absence. */
export interface BucketDeletionEvidence {
  preparing(bucket: BucketAttributes): void;
  verified(): Promise<void>;
}

/** One fixed bucket per saved trial. No update, replacement or arbitrary names. */
interface BucketResource
  extends ResourceLike<
    "Berth.OCI.Bucket",
    { operation: string },
    BucketAttributes,
    never,
    undefined,
    never
  > {}
/** Public Alchemy resource constructor used by the caller's plan/apply lifecycle. */
export const OciBucket = Resource<BucketResource>("Berth.OCI.Bucket");

/** Validate and capture immutable intent before any SDK call; no settings are caller-selectable. */
export function makeBucket(
  saved: BucketIntent,
  client: BucketClient,
  deletion?: BucketDeletionEvidence,
) {
  const i = Object.freeze({ ...saved });
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  const namingOperation = i.retrySource ?? i.operation;
  if (
    !uuid.test(namingOperation) ||
    !uuid.test(i.operation) ||
    !uuid.test(i.marker) ||
    (i.retainedBucket !== undefined &&
      (!i.retrySource || !uuid.test(i.retainedBucket.marker))) ||
    i.bucket !== `berth-${namingOperation.replaceAll("-", "")}` ||
    !/^ocid1[.]compartment[.]oc1[.][.][A-Za-z0-9]{1,128}$/.test(
      i.compartment,
    ) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(i.namespace) ||
    i.region !== client.region
  )
    throw new BucketFailure("invalid-intent");

  /** Compare provider identity and every supported security setting, not just name or marker. */
  function verify(
    b: ObservedBucket,
    etag: string,
    known?: BucketAttributes,
  ): BucketAttributes {
    if (
      !isBucketId(b?.id) ||
      typeof etag !== "string" ||
      !etag ||
      etag.length > 256 ||
      b.etag !== etag
    )
      throw new BucketFailure("revision");
    const configuration = bucketConfiguration(b);
    if (configuration === "invalid") throw new BucketFailure("configuration");
    if (
      b.namespace !== i.namespace ||
      b.name !== i.bucket ||
      b.compartmentId !== i.compartment ||
      b.freeformTags?.["berth-operation"] !==
        (i.retainedBucket ? namingOperation : i.operation) ||
      b.freeformTags?.["berth-marker"] !==
        (i.retainedBucket?.marker ?? i.marker) ||
      (i.retainedBucket !== undefined && b.id !== i.retainedBucket.id)
    )
      throw new BucketFailure("ownership");
    if (
      known &&
      (known.id !== b.id ||
        known.operation !== i.operation ||
        known.marker !== i.marker)
    )
      throw new BucketFailure("ownership");
    if (configuration !== "matches") throw new BucketFailure("configuration");
    return { id: b.id, etag, operation: i.operation, marker: i.marker };
  }

  /** Complete bounded listing is the only absence proof; HTTP errors never mean absent. */
  async function exists(cleanup: boolean) {
    const r = await client.list(i, cleanup);
    if (
      !Array.isArray(r.items) ||
      r.opcNextPage !== undefined ||
      r.items.length > 1 ||
      r.items.some(
        (b) =>
          b.name !== i.bucket ||
          b.namespace !== i.namespace ||
          b.compartmentId !== i.compartment,
      )
    )
      throw new BucketFailure("collision");
    return r.items.length === 1;
  }

  /** Separate retention rules and access grants must be empty, without hidden pagination. */
  async function restrictions(cleanup: boolean) {
    const r = await client.retention(i, cleanup),
      g = await client.grants(i, cleanup);
    const rules = r.retentionRuleCollection?.items;
    if (
      r.opcNextPage !== undefined ||
      !Array.isArray(rules) ||
      rules.length ||
      g.opcNextPage !== undefined ||
      !Array.isArray(g.items) ||
      g.items.length
    )
      throw new BucketFailure("configuration");
  }

  /** Read may establish absence, but never adopts an existing name without saved identity. */
  async function read(known?: BucketAttributes, cleanup = false) {
    if (!(await exists(cleanup))) return undefined;
    const r = await client.get(i, cleanup);
    const value = verify(r.bucket, r.eTag, known);
    if (!cleanup && i.retainedBucket && value.etag !== i.retainedBucket.etag)
      throw new BucketFailure("revision");
    if (!known) throw new BucketFailure("identity-unrecorded");
    await restrictions(cleanup);
    return value;
  }

  return {
    /** Pure exact proposal; IAM alone does not enforce private settings or resource count. */
    plan: () => createProposal(i),
    read,
    /** A collision or ambiguous prior create stops here; no automatic adoption or replay. */
    async create() {
      if (i.retainedBucket) throw new BucketFailure("invalid-intent");
      if (await read()) throw new BucketFailure("collision");
      const r = await client.create(i);
      const value = verify(r.bucket, r.eTag);
      await restrictions(false);
      return value;
    },
    /** Delete only a newly inspected empty owned bucket at its unchanged revision. */
    async remove(known: BucketAttributes) {
      if (i.retainedBucket) throw new BucketFailure("invalid-intent");
      const before = await read(known, true);
      if (!before) {
        await deletion?.verified();
        return;
      }
      const objects = (await client.objects(i)).listObjects;
      const uploads = await client.uploads(i);
      if (
        !Array.isArray(objects?.objects) ||
        objects.objects.length ||
        !noListedPrefixes(objects.prefixes) ||
        objects.nextStartWith !== undefined ||
        !noMultipartUploads(uploads)
      )
        throw new BucketFailure("not-empty");
      const latest = await client.get(i, true);
      const current = verify(latest.bucket, latest.eTag, known);
      if (current.etag !== before.etag) throw new BucketFailure("revision");
      deletion?.preparing(current);
      await client.remove(i, current.etag);
      if (await exists(true)) throw new BucketFailure("unknown-outcome");
      await deletion?.verified();
    },
  };
}

/**
 * Public provider API; immutable intent is injected, never read from arbitrary props.
 * Set cleanup for destroy planning/apply: reads use the protected cleanup reserve
 * and reconciliation refuses creation. Ordinary mode never recreates missing state.
 */
export function bucketProvider(
  saved: BucketIntent,
  client: BucketClient,
  cleanup = false,
  deletion?: BucketDeletionEvidence,
) {
  const intent = Object.freeze({ ...saved });
  const bucket = makeBucket(intent, client, deletion);
  /** Preserve typed safe diagnostics across the Effect boundary. */
  const run = <T>(work: () => Promise<T>) =>
    Effect.tryPromise({
      try: work,
      catch: (error) =>
        error instanceof BucketFailure
          ? error
          : new BucketFailure("unknown-outcome"),
    });
  /** Refuse updates or a different operation before any cloud access. */
  const check = (operation: string) => {
    if (operation !== intent.operation)
      throw new BucketFailure("invalid-intent");
  };
  return Provider.succeed(OciBucket, {
    version: 1,
    read: ({ olds, output }) =>
      run(async () => {
        check(olds.operation);
        const value = await bucket.read(output, cleanup);
        if (output && !value && !cleanup) throw new BucketFailure("ownership");
        return value;
      }),
    reconcile: ({ news, output }) =>
      run(async () => {
        check(news.operation);
        if (cleanup) throw new BucketFailure("invalid-intent");
        if (output) {
          const value = await bucket.read(output);
          if (!value) throw new BucketFailure("ownership");
          return value;
        }
        return bucket.create();
      }),
    delete: ({ olds, output, force }) =>
      run(async () => {
        check(olds.operation);
        if (force) throw new BucketFailure("invalid-intent");
        await bucket.remove(output);
      }),
  });
}
