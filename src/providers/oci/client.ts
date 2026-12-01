import {
  type HttpClient,
  NoRetryConfigurationDetails,
  type RequestSigner,
} from "oci-common";
import {
  models as model,
  ObjectStorageClient,
  requests,
  type responses,
} from "oci-objectstorage";
import {
  boundedJson,
  discardBody,
  fetchUntilAborted,
  untilAborted,
} from "../../http/bounded-json.ts";
import { nameRefreshPageHeaders } from "./response-receipt.ts";

/** Saved public intent; credentials and owner/admin identities never enter resource state. */
export interface BucketIntent {
  operation: string;
  /** A linked authorization uses the original operation only to derive its exact bucket name. */
  retrySource?: string;
  /** Reuse only the proved original bucket. Child object writes retain the child marker. */
  retainedBucket?: { id: string; etag: string; marker: string };
  marker: string;
  bucket: string;
  compartment: string;
  namespace: string;
  region: string;
}
/** Only these ledger actions may be charged by this provider. */
export type BucketAction =
  | "inspect"
  | "inspect_cleanup"
  | "create_bucket"
  | "delete_bucket"
  | "put_object"
  | "delete_object";
/** Read purposes that can substantiate identity or scoped absence. */
export type BucketObservation = "bucket-identity" | "bucket-list";

/**
 * Integration contract: reserve and commit before invoking send exactly once.
 * A missing/duplicate reservation must not invoke send. Keep ambiguous mutations
 * unresolved; disable transport retries and persist definite outcomes separately.
 */
export interface BudgetedDispatcher {
  /** One callback invocation is one underlying SDK request, never a pagination loop. */
  dispatch<T>(
    action: BucketAction,
    send: () => Promise<T>,
    observation?: BucketObservation,
  ): Promise<T>;
}
/** Structural subset of the pinned SDK, injectable without cloud credentials. */
export interface BucketSdk {
  endpoint: string;
  /** One bounded compartment page; an incomplete inventory is rejected. */
  listBuckets(request: requests.ListBucketsRequest): Promise<{
    items: Pick<model.BucketSummary, "name" | "namespace" | "compartmentId">[];
    opcNextPage?: string;
  }>;
  /** Metadata and response revision must agree. */
  getBucket(
    request: requests.GetBucketRequest,
  ): Promise<{ bucket: model.Bucket; eTag: string }>;
  /** Create returns a provider identity; no update/adoption API is exposed. */
  createBucket(
    request: requests.CreateBucketRequest,
  ): Promise<{ bucket: model.Bucket; eTag: string }>;
  /** Revision-bound deletion; the service must reject a nonempty bucket. */
  deleteBucket(request: requests.DeleteBucketRequest): Promise<unknown>;
  /** Retention is a separate resource, not inferred from bucket defaults. */
  listRetentionRules(request: requests.ListRetentionRulesRequest): Promise<{
    retentionRuleCollection: { items: unknown[] };
    opcNextPage?: string;
  }>;
  /** A single object is enough to forbid deletion; no bulk deletion exists. */
  listObjects(request: requests.ListObjectsRequest): Promise<{
    listObjects: {
      objects: unknown[];
      prefixes?: string[];
      nextStartWith?: string;
    };
  }>;
  /** Outstanding multipart work also forbids deletion. */
  listMultipartUploads(
    request: requests.ListMultipartUploadsRequest,
  ): Promise<{ items: unknown[]; opcNextPage?: string }>;
  /** Preauthenticated grants are unexpected even on a private bucket. */
  listPreauthenticatedRequests(
    request: requests.ListPreauthenticatedRequestsRequest,
  ): Promise<{ items: unknown[]; opcNextPage?: string }>;
}
/** Safe categories only; never carry SDK response bodies, URLs or credentials. */
export type BucketFailureCode =
  | "invalid-intent"
  | "forbidden"
  | "unavailable"
  | "precondition"
  | "collision"
  | "ownership"
  | "configuration"
  | "identity-unrecorded"
  | "not-empty"
  | "revision"
  | "unknown-outcome"
  | "budget"
  | "checksum";
/** Compatible with Alchemy's public ProviderError contract. */
export class BucketFailure extends Error {
  readonly _tag = "BucketFailure";
  /** Fixed code is both the public diagnostic and log-safe message. */
  constructor(readonly code: BucketFailureCode) {
    super(code);
  }
}

/** Closed diagnostics only; never retain raw exception text, requests, credentials or causes. */
const transportFailures = {
  prepare: "OCI request preparation failed",
  sign: "OCI request signing failed",
  send: "OCI transport send failed",
} as const;

/** SDK wrapping preserves this fixed message; it is diagnostic evidence, never a settlement receipt. */
class TransportFailure extends Error {
  constructor(stage: keyof typeof transportFailures) {
    super(transportFailures[stage]);
  }
}

/** Exact private Standard proposal; absence of a KMS key selects Oracle-managed encryption. */
export function createProposal(i: BucketIntent): requests.CreateBucketRequest {
  return {
    namespaceName: i.namespace,
    createBucketDetails: {
      compartmentId: i.compartment,
      name: i.bucket,
      publicAccessType:
        model.CreateBucketDetails.PublicAccessType.NoPublicAccess,
      storageTier: model.CreateBucketDetails.StorageTier.Standard,
      versioning: model.CreateBucketDetails.Versioning.Disabled,
      autoTiering: "Disabled",
      objectEventsEnabled: false,
      freeformTags: {
        "berth-operation": i.operation,
        "berth-marker": i.marker,
      },
    },
  };
}

/** All network entry points pass through a mandatory dispatcher and per-request no-retry configuration. */
export function bucketClient(
  sdk: BucketSdk,
  dispatcher: BudgetedDispatcher,
  homeRegion: string,
) {
  const send = requestSender(sdk, dispatcher, homeRegion);
  const retryConfiguration = NoRetryConfigurationDetails;
  return {
    region: homeRegion,
    /** Never use an automatic SDK paginator: each request needs its own reservation. */
    list: (i: BucketIntent, cleanup = false) =>
      send(
        cleanup ? "inspect_cleanup" : "inspect",
        () =>
          sdk.listBuckets({
            namespaceName: i.namespace,
            compartmentId: i.compartment,
            limit: 2,
            retryConfiguration,
          }),
        "bucket-list",
      ),
    /** Request opt-in tiering metadata so ownership validation also works on read and final pre-delete inspection. */
    get: (i: BucketIntent, cleanup = false) =>
      send(
        cleanup ? "inspect_cleanup" : "inspect",
        () =>
          sdk.getBucket({
            namespaceName: i.namespace,
            bucketName: i.bucket,
            fields: [requests.GetBucketRequest.Fields.AutoTiering],
            retryConfiguration,
          }),
        "bucket-identity",
      ),
    /** Read at most one rules response; any rule or continuation blocks the trial. */
    retention: (i: BucketIntent, cleanup = false) =>
      send(cleanup ? "inspect_cleanup" : "inspect", () =>
        sdk.listRetentionRules({
          namespaceName: i.namespace,
          bucketName: i.bucket,
          retryConfiguration,
        }),
      ),
    /** Reject any object instead of sweeping unexpected contents. */
    objects: (i: BucketIntent) =>
      send("inspect_cleanup", () =>
        sdk.listObjects({
          namespaceName: i.namespace,
          bucketName: i.bucket,
          limit: 1,
          retryConfiguration,
        }),
      ),
    /** Outstanding uploads must be reconciled outside this provider. */
    uploads: (i: BucketIntent) =>
      send("inspect_cleanup", () =>
        sdk.listMultipartUploads({
          namespaceName: i.namespace,
          bucketName: i.bucket,
          limit: 1,
          retryConfiguration,
        }),
      ),
    /** Grants are checked without attempting their removal. */
    grants: (i: BucketIntent, cleanup = false) =>
      send(cleanup ? "inspect_cleanup" : "inspect", () =>
        sdk.listPreauthenticatedRequests({
          namespaceName: i.namespace,
          bucketName: i.bucket,
          limit: 1,
          retryConfiguration,
        }),
      ),
    /** Create carries the saved marker; the caller must preserve uncertain completion. */
    create: (i: BucketIntent) =>
      send(
        "create_bucket",
        () => sdk.createBucket({ ...createProposal(i), retryConfiguration }),
        "bucket-identity",
      ),
    /** The inspected ETag is mandatory; never retry without it. */
    async remove(i: BucketIntent, etag: string) {
      if (!etag.trim()) throw new BucketFailure("revision");
      return send("delete_bucket", () =>
        sdk.deleteBucket({
          namespaceName: i.namespace,
          bucketName: i.bucket,
          ifMatch: etag,
          retryConfiguration,
        }),
      );
    },
  };
}

/** Budgeted client port shared with the pure lifecycle owner. */
export type BucketClient = ReturnType<typeof bucketClient>;
/** Pinned SDK's observed bucket shape, never a credential container. */
export type ObservedBucket = model.Bucket;

/** These SDK responses preserve nonempty page headers for the lifecycle to reject. */
const readsWithPageHeader = new Set([
  "listBuckets",
  "listMultipartUploads",
  "listObjectVersions",
  "listPreauthenticatedRequests",
  "listRetentionRules",
]);

/**
 * Construct the production SDK with an injected single-send signed transport.
 * Strip error bodies before the SDK retrier can log them. The caller owns closing
 * the client, must disable transport retries and must not install OCI debug loggers.
 * Transport failures remain ambiguous; no original exception or response is logged.
 */
export function safeBucketSdk(transport: HttpClient): ObjectStorageClient {
  return new ObjectStorageClient(
    {
      httpClient: {
        /** Reject incomplete evidence that the SDK would silently discard. */
        async send(...args) {
          try {
            const response = await transport.send(...args);
            if (response.ok) {
              const expectedStatus = args[0].method === "DELETE" ? 204 : 200;
              const page = response.headers.get("opc-next-page");
              if (
                response.status === expectedStatus &&
                (page === null ||
                  (page !== "" && readsWithPageHeader.has(args[3] ?? "")))
              )
                return response;
              discardBody(response.body);
              // An invalid success response may still have applied a mutation.
              throw new TransportFailure("send");
            }
            // Keep error response details out of SDK diagnostics.
            discardBody(response.body);
            return new Response(
              JSON.stringify({
                code: "ProviderRejected",
                message: "OCI request failed",
              }),
              {
                status: response.status,
                headers: { "content-type": "application/json" },
              },
            );
          } catch (error) {
            throw error instanceof TransportFailure
              ? error
              : new Error("OCI transport failed");
          }
        },
      },
    },
    { retryConfiguration: NoRetryConfigurationDetails },
  );
}

/** Shared one-reservation/one-send boundary for bucket and object requests. */
function requestSender(
  sdk: { endpoint: string },
  dispatcher: BudgetedDispatcher,
  homeRegion: string,
) {
  if (!/^[a-z]{2}-[a-z]+-[1-9]$/.test(homeRegion))
    throw new BucketFailure("invalid-intent");
  const endpoint = `https://objectstorage.${homeRegion}.oraclecloud.com`;
  sdk.endpoint = endpoint;

  /** Catch only after the dispatcher has observed the original transport result for its journal. */
  async function send<T>(
    action: BucketAction,
    work: () => Promise<T>,
    observation?: BucketObservation,
  ): Promise<T> {
    let invoked = false;
    try {
      return await dispatcher.dispatch(
        action,
        async () => {
          if (invoked || sdk.endpoint !== endpoint)
            throw new BucketFailure("budget");
          invoked = true;
          return work();
        },
        observation,
      );
    } catch (error) {
      if (error instanceof BucketFailure) throw error;
      const message =
        error && typeof error === "object" && "message" in error
          ? error.message
          : undefined;
      const stage =
        Object.entries(transportFailures).find(
          ([, value]) => value === message,
        )?.[0] ?? "unknown";
      console.warn("berth.oci.request-failure", { action, stage });
      const status =
        error && typeof error === "object" && "statusCode" in error
          ? error.statusCode
          : undefined;
      throw new BucketFailure(
        status === 403 || status === 401
          ? "forbidden"
          : status === 412
            ? "precondition"
            : status === 409
              ? "collision"
              : [
                    "create_bucket",
                    "delete_bucket",
                    "put_object",
                    "delete_object",
                  ].includes(action)
                ? "unknown-outcome"
                : "unavailable",
      );
    }
  }

  return send;
}

/** Metadata captured by HEAD/GET; headers alone do not prove the bytes. */
export type ObjectObservation = Pick<
  responses.HeadObjectResponse,
  "eTag" | "opcMeta" | "contentLength"
> &
  Partial<
    Pick<
      responses.HeadObjectResponse,
      "versionId" | "opcMultipartMd5" | "storageTier"
    >
  >;

/** No recorded prefixes may be inferred from a non-array provider value. */
export function noListedPrefixes(prefixes: unknown) {
  return (
    prefixes === undefined || (Array.isArray(prefixes) && prefixes.length === 0)
  );
}

/** Empty multipart inventory requires a typed page with no continuation. */
export function noMultipartUploads(page: {
  items: unknown[];
  opcNextPage?: string;
}) {
  return (
    Array.isArray(page.items) &&
    page.items.length === 0 &&
    page.opcNextPage === undefined
  );
}

/** Narrow object API; no multipart writer or bulk-delete capability is exposed. */
export interface ObjectSdk extends BucketSdk {
  /** Complete bounded inventory, never prefix-only ownership evidence. */
  listObjects(r: requests.ListObjectsRequest): Promise<{
    listObjects: {
      objects: { name: string }[];
      prefixes?: string[];
      nextStartWith?: string;
    };
  }>;
  /** Any historic version or delete marker stops the trial. */
  listObjectVersions(r: requests.ListObjectVersionsRequest): Promise<{
    objectVersionCollection: {
      items: Pick<
        model.ObjectVersionSummary,
        "name" | "versionId" | "isDeleteMarker"
      >[];
      prefixes?: string[];
    };
    opcNextPage?: string;
  }>;
  /** Upload one fixed byte buffer with create-only protection. */
  putObject(r: requests.PutObjectRequest): Promise<{ eTag: string }>;
  /** Inspect metadata before binding GET to this revision. */
  headObject(r: requests.HeadObjectRequest): Promise<ObjectObservation>;
  /** Caller consumes or cancels the returned stream within the byte bound. */
  getObject(
    r: requests.GetObjectRequest,
  ): Promise<
    ObjectObservation & { value: responses.GetObjectResponse["value"] }
  >;
  /** Delete only at an inspected revision, never by version ID. */
  deleteObject(r: requests.DeleteObjectRequest): Promise<unknown>;
}

/** OCI ListBuckets documents a maximum page size of 1,000 buckets. */
export const managedBucketPageLimit = 1000;
const managedBucketPageBytes = 1024 * 1024;

/** Budgeted object adapter using the same explicit endpoint and safe error contract. */
export function objectClient(
  sdk: ObjectSdk,
  dispatcher: BudgetedDispatcher,
  region: string,
) {
  const send = requestSender(sdk, dispatcher, region),
    retryConfiguration = NoRetryConfigurationDetails;
  /** Fixed target parameters; callers never supply SDK request options. */
  const target = (i: BucketIntent) => ({
    namespaceName: i.namespace,
    bucketName: i.bucket,
    retryConfiguration,
  });
  /** Reject a missing revision before reserving any request. */
  const revision = (etag: string) => {
    if (!etag.trim()) throw new BucketFailure("revision");
    return etag;
  };
  return {
    bucket: bucketClient(sdk, dispatcher, region),
    /** Use one compartment-wide bounded page for managed bucket absence. */
    listManagedBuckets: (i: BucketIntent) =>
      send(
        "inspect_cleanup",
        () =>
          sdk.listBuckets({
            namespaceName: i.namespace,
            compartmentId: i.compartment,
            limit: managedBucketPageLimit,
            retryConfiguration,
          }),
        "bucket-list",
      ),
    /** Inspect all names with a bounded page; no pagination loop. */
    list: (i: BucketIntent, cleanup: boolean) =>
      send(cleanup ? "inspect_cleanup" : "inspect", () =>
        sdk.listObjects({ ...target(i), limit: 2 }),
      ),
    /** Detect history even if current-object listing is empty. */
    versions: (i: BucketIntent, cleanup: boolean) =>
      send(cleanup ? "inspect_cleanup" : "inspect", () =>
        sdk.listObjectVersions({ ...target(i), limit: 2 }),
      ),
    /** Unfinished multipart work is unexpected in this trial. */
    uploads: (i: BucketIntent, cleanup: boolean) =>
      send(cleanup ? "inspect_cleanup" : "inspect", () =>
        sdk.listMultipartUploads({ ...target(i), limit: 1 }),
      ),
    /** Only the deterministic payload is supplied by the lifecycle helper. */
    put: (i: BucketIntent, name: string, body: Uint8Array, digest: string) =>
      send("put_object", () =>
        sdk.putObject({
          ...target(i),
          objectName: name,
          putObjectBody: body,
          contentLength: body.length,
          ifNoneMatch: "*",
          contentType: "application/octet-stream",
          storageTier: model.StorageTier.Standard,
          opcMeta: {
            "berth-operation": i.operation,
            "berth-marker": i.marker,
            "berth-sha256": digest,
          },
        }),
      ),
    /** Bind the subsequent body read to the inspected revision. */
    head: (i: BucketIntent, name: string, cleanup: boolean) =>
      send(cleanup ? "inspect_cleanup" : "inspect", async () =>
        normalizeObject(
          await sdk.headObject({ ...target(i), objectName: name }),
        ),
      ),
    /** No range reads: caller checks exactly the fixed object length. */
    get: (i: BucketIntent, name: string, etag: string, cleanup: boolean) => {
      const ifMatch = revision(etag);
      return send(cleanup ? "inspect_cleanup" : "inspect", async () =>
        normalizeObject(
          await sdk.getObject({ ...target(i), objectName: name, ifMatch }),
        ),
      );
    },
    /** No unconditional fallback after precondition failure. */
    remove: (i: BucketIntent, name: string, etag: string) => {
      const ifMatch = revision(etag);
      return send("delete_object", () =>
        sdk.deleteObject({ ...target(i), objectName: name, ifMatch }),
      );
    },
  };
}

/** Lifecycle port carries no credentials and has no overwrite operation. */
export type ObjectClient = ReturnType<typeof objectClient>;

/** The pinned SDK retains opc-meta- on response keys but expects unprefixed PUT keys. */
function normalizeObject<T extends ObjectObservation>(response: T): T {
  return {
    ...response,
    opcMeta: Object.fromEntries(
      Object.entries(response.opcMeta)
        .filter(([key]) => key.startsWith("opc-meta-"))
        .map(([key, value]) => [key.slice(9), value]),
    ),
  };
}

/**
 * Bind SDK JSON and object reads to the transport deadline, including when the
 * injected fetcher itself does not propagate abort into its response body.
 */
function interruptibleBody(
  response: Response,
  signal: AbortSignal,
  maximumBytes = Number.POSITIVE_INFINITY,
) {
  if (!response.ok || !response.body) return response;
  const reader = response.body.getReader();
  let finished = false;
  let remainingBytes = maximumBytes;
  let stop: () => void;

  /** Release ownership at EOF or start best-effort cancellation on incomplete reads. */
  function finish(cancel: boolean) {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", stop);
    if (cancel) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  const body = new ReadableStream<Uint8Array>(
    {
      /** Error the downstream stream at the deadline, including an unread response. */
      start(output) {
        stop = () => {
          finish(true);
          output.error(new TransportFailure("send"));
        };
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
      },
      /** Forward a single chunk under backpressure, with redacted stream failures. */
      async pull(output) {
        try {
          const part = await reader.read();
          if (finished) return;
          if (part.done) {
            finish(false);
            output.close();
          } else {
            remainingBytes -= part.value.byteLength;
            if (remainingBytes < 0) stop();
            else output.enqueue(part.value);
          }
        } catch {
          if (!finished) stop();
        }
      },
      /** Propagate cancellation without coupling the SDK to the upstream hook. */
      cancel() {
        finish(true);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Observe response provenance and raw JSON before the SDK normalizes either. */
type NameRefreshPage = ReturnType<typeof nameRefreshPageHeaders> & {
  items: unknown;
};
const nameRefreshRequestMs = 20_000;

/**
 * Production single-send transport with cancellation covering response-body reads.
 * Only a preconstructed restricted signer is accepted, never owner credentials or
 * ambient config. The fixed refresh listing uses its durable execution cutoff with
 * a 20-second ceiling. Other calls retain the five-second maximum.
 * Writes fail closed unless the caller supplies the ledger-derived creation deadline;
 * signing cannot extend that deadline. DELETE retains the cleanup window.
 */
export function boundedObjectSdk(
  signer: RequestSigner,
  execution: AbortSignal,
  fetcher: typeof fetch = fetch,
  requestMs = 5000,
  creation: { creationDeadline: number; now?: () => number } = {
    creationDeadline: 0,
  },
  refreshPage?: {
    url: string;
    started: number;
    received?: NameRefreshPage;
  },
) {
  if (!Number.isInteger(requestMs) || requestMs < 1 || requestMs > 5000)
    throw new BucketFailure("invalid-intent");
  let lastReceipt: {
    date: string | null;
    requestId: string | null;
    status: number;
  } | null = null;
  let refreshed = false;
  const sdk = safeBucketSdk({
    /** Refuse redirects/other services and abort both headers and streamed body on deadline. */
    async send(request, forceExcludeBody) {
      let stage: keyof typeof transportFailures = "prepare";
      try {
        const url = new URL(request.uri);
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          !/^objectstorage[.][a-z]{2}-[a-z]+-[1-9][.]oraclecloud[.]com$/.test(
            url.hostname,
          ) ||
          !url.pathname.startsWith("/n/")
        )
          throw Error("Target rejected");
        if (refreshPage) {
          if (
            refreshed ||
            request.method !== "GET" ||
            url.href !== refreshPage.url
          )
            throw Error("Name refresh target rejected");
          refreshed = true;
        }
        const clock = creation.now ?? Date.now;
        const write = request.method === "POST" || request.method === "PUT";
        const remaining = creation.creationDeadline - clock();
        if (write && (!Number.isFinite(remaining) || remaining <= 0))
          throw Error("Creation deadline");
        const timeout = refreshPage ? nameRefreshRequestMs : requestMs;
        const signal = AbortSignal.any([
          execution,
          AbortSignal.timeout(
            write ? Math.min(timeout, Math.ceil(remaining)) : timeout,
          ),
        ]);
        signal.throwIfAborted();
        const raw = request.body;
        if (
          raw !== undefined &&
          typeof raw !== "string" &&
          !(raw instanceof Uint8Array)
        )
          throw Error("Body rejected");
        const body =
          typeof raw === "string"
            ? raw
            : raw === undefined
              ? undefined
              : new Uint8Array(raw);
        stage = "sign";
        // The SDK excludes binary Object Storage PUT bodies from its text-body signing path.
        await untilAborted(signal, () =>
          signer.signHttpRequest(request, forceExcludeBody),
        );
        stage = "prepare";
        const response = await fetchUntilAborted(signal, () => {
          if (write) {
            const dispatchAt = clock();
            if (
              !Number.isFinite(dispatchAt) ||
              dispatchAt >= creation.creationDeadline
            )
              throw Error("Creation deadline");
          }
          signal.throwIfAborted();
          stage = "send";
          return fetcher(request.uri, {
            method: request.method,
            headers: request.headers,
            signal,
            redirect: "error",
            ...(refreshPage ? { cache: "no-store" } : {}),
            ...(body === undefined ? {} : { body }),
          });
        });
        if (refreshPage && response.status === 200) {
          const page: NameRefreshPage = {
            ...nameRefreshPageHeaders(
              response.headers,
              refreshPage.started,
              Date.now(),
            ),
            items: null,
          };
          refreshPage.received = page;
          if (!page.receipt) {
            discardBody(response.body);
            return new Response("[]", { headers: response.headers });
          }
          // The SDK requests JSON through this method. Validate strict UTF-8,
          // chunks and deadline and retain the original rows before it maps them.
          return Object.assign(response, {
            /** Keep unmodified rows for scope evidence while the SDK receives bounded JSON. */
            async json() {
              page.items = await boundedJson(
                response.body,
                signal,
                managedBucketPageBytes,
              );
              return page.items;
            },
          });
        }
        const managedBucketPage =
          request.method === "GET" &&
          /^[/]n[/][^/]+[/]b$/.test(url.pathname) &&
          url.searchParams.get("limit") === String(managedBucketPageLimit);
        if (managedBucketPage || request.method === "DELETE") {
          lastReceipt = {
            date: response.headers.get("date"),
            requestId: response.headers.get("opc-request-id"),
            status: response.status,
          };
        }
        return interruptibleBody(
          response,
          signal,
          managedBucketPage ? managedBucketPageBytes : undefined,
        );
      } catch {
        throw new TransportFailure(stage);
      }
    },
  });
  return Object.assign(sdk, {
    /** Recover private metadata from this SDK's most recent receipt-bearing HTTP response. */
    teardownReceipt: () => lastReceipt,
  });
}

/** Read the one exact ListBuckets page reserved by the durable name refresh. */
export async function listNameRefreshBuckets(
  target: { region: string; namespace: string; compartment: string },
  signer: RequestSigner,
  signal: AbortSignal,
  fetcher: typeof fetch,
) {
  const endpoint = `https://objectstorage.${target.region}.oraclecloud.com`;
  const url = new URL(`/n/${encodeURIComponent(target.namespace)}/b`, endpoint);
  url.searchParams.set("compartmentId", target.compartment);
  url.searchParams.set("limit", String(managedBucketPageLimit));
  const page: { url: string; started: number; received?: NameRefreshPage } = {
    url: url.href,
    started: Date.now(),
  };
  const sdk = boundedObjectSdk(signer, signal, fetcher, 5000, undefined, page);
  sdk.endpoint = endpoint;
  try {
    try {
      await sdk.listBuckets({
        namespaceName: target.namespace,
        compartmentId: target.compartment,
        limit: managedBucketPageLimit,
        retryConfiguration: NoRetryConfigurationDetails,
      });
    } catch (error) {
      signal.throwIfAborted();
      // A malformed success can still establish a pagination or invalid-reply gap.
      if (!page.received) throw error;
      page.received.items = null;
    }
    if (!page.received) throw new BucketFailure("unavailable");
    return page.received;
  } finally {
    sdk.close();
  }
}
