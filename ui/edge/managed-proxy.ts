import { boundedJson, fetchUntilAborted } from "../../src/http/bounded-json.js";
import {
  bucketNameRefreshPath,
  decodeNameRefreshRequest,
  decodeNameRefreshStart,
  decodeNameRefreshStatus,
  readNameRefreshId,
} from "../contracts/bucket-name-refresh.js";
import {
  decodeBucketApproval,
  decodeBucketCancellation,
  decodeBucketReview,
} from "../contracts/bucket-review.js";
import {
  bucketApprovalPath,
  bucketCancellationPath,
  bucketReviewPath,
  bucketVerificationPath,
  readBucketReviewInput,
} from "../contracts/bucket-review-path.js";
import {
  bucketTeardownApprovalPath,
  bucketTeardownReviewPath,
  decodeBucketTeardownPlan,
} from "../contracts/bucket-teardown.js";
import { isOperationId } from "../contracts/history-fields.js";
import {
  decodeBucketVerification,
  isInventoryCursor,
} from "../contracts/inventory.js";
import { historyProxy } from "./history-proxy.js";
import { inventoryProxy } from "./inventory-proxy.js";
import { ociStorageProxy } from "./oci-storage-proxy.js";
import { ownerEvidenceProxy } from "./owner-evidence-proxy.js";
import { matches, type OwnerEvidenceBindings, origin } from "./read-proxy.js";
import { retryProxy } from "./retry-proxy.js";

/** Secrets for the separate action artifact. Only service credentials go upstream. */
export interface ManagedPagesContext {
  request: Request;
  env: OwnerEvidenceBindings & {
    BERTH_HISTORY_SITE_ORIGIN?: string;
    BERTH_BUCKET_NEON_ORIGIN?: string;
    BERTH_BUCKET_ACCESS_TOKEN?: string;
    BERTH_BUCKET_READ_UPSTREAM_TOKEN?: string;
    BERTH_BUCKET_ACTION_UPSTREAM_TOKEN?: string;
    BERTH_OCI_STORAGE_NEON_ORIGIN?: string;
  };
}

const tokenShape = /^[A-Za-z0-9_-]{32,128}$/;
const actionRoutes = new Map<
  string,
  {
    field: "plan" | "operation" | "instance";
    decode: (value: unknown, id: string) => unknown;
  }
>([
  [bucketApprovalPath, { field: "plan", decode: decodeBucketApproval }],
  [
    bucketCancellationPath,
    { field: "operation", decode: decodeBucketCancellation },
  ],
  [
    bucketVerificationPath,
    { field: "instance", decode: decodeBucketVerification },
  ],
  [
    bucketTeardownReviewPath,
    { field: "instance", decode: decodeBucketTeardownPlan },
  ],
  [bucketTeardownApprovalPath, { field: "plan", decode: decodeBucketApproval }],
]);

/** Return fixed JSON with no upstream headers or replayable cache entry. */
function reply(
  value: unknown,
  status: number,
  headers: Record<string, string> = {},
) {
  return Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

/** Keep application read, action and browser credentials distinct. */
function credentials(env: ManagedPagesContext["env"]) {
  const browser = env.BERTH_BUCKET_ACCESS_TOKEN;
  const read = env.BERTH_BUCKET_READ_UPSTREAM_TOKEN;
  const action = env.BERTH_BUCKET_ACTION_UPSTREAM_TOKEN;
  const otherTokens = [
    env.BERTH_HISTORY_ACCESS_TOKEN,
    env.BERTH_HISTORY_UPSTREAM_TOKEN,
    env.BERTH_INVENTORY_UPSTREAM_TOKEN,
    env.BERTH_OCI_STORAGE_UPSTREAM_TOKEN,
    env.BERTH_OCI_EVIDENCE_UPSTREAM_TOKEN,
  ];
  if (
    !browser ||
    !read ||
    !action ||
    ![browser, read, action].every(
      (token) => tokenShape.test(token) && !otherTokens.includes(token),
    ) ||
    new Set([browser, read, action]).size !== 3
  ) {
    throw Error("Invalid managed hosting bindings");
  }
  return { browser, read, action };
}

/** Admit only the fixed method, bounded request shape and exact identity for a bucket action. */
async function bucketAction(
  request: Request,
  url: URL,
  site: URL,
  target: URL,
  keys: ReturnType<typeof credentials>,
  upstream: typeof fetch,
) {
  const action = actionRoutes.get(url.pathname);
  const refresh = url.pathname === bucketNameRefreshPath;
  const post = request.method === "POST";
  const method = refresh ? request.method : action ? "POST" : "GET";
  if (request.method !== method || (refresh && !post && method !== "GET")) {
    return reply({ error: "method-not-allowed" }, 405, {
      allow: refresh ? "GET, POST" : method,
    });
  }
  const originHeader = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (
    url.origin !== site.origin ||
    (post
      ? originHeader !== site.origin
      : originHeader !== null && originHeader !== site.origin) ||
    (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none")
  ) {
    return reply({ error: "forbidden" }, 403);
  }
  const authorization = request.headers.get("authorization") ?? "";
  if (
    authorization.length > 135 ||
    !(await matches(authorization, `Bearer ${keys.browser}`))
  ) {
    return reply({ error: "unauthorized" }, 401);
  }
  let id: string | undefined;
  let startsAt: string | undefined;
  let payload: string | undefined;
  if (post) {
    try {
      if (
        url.search ||
        request.headers.get("content-type") !== "application/json"
      )
        throw Error();
      const body = await boundedJson(
        request.body,
        AbortSignal.any([request.signal, AbortSignal.timeout(1000)]),
        refresh ? 256 : 128,
      );
      if (refresh) {
        payload = JSON.stringify(decodeNameRefreshRequest(body));
      } else {
        if (
          !action ||
          !body ||
          typeof body !== "object" ||
          Array.isArray(body) ||
          Object.keys(body).length !== 1
        )
          throw Error();
        const value = (body as Record<string, unknown>)[action.field];
        if (
          typeof value !== "string" ||
          !(action.field === "instance"
            ? isInventoryCursor(value)
            : isOperationId(value))
        )
          throw Error();
        id = value;
        payload = JSON.stringify({ [action.field]: value });
      }
    } catch {
      return reply(
        refresh
          ? { kind: "rejected", reason: "invalid-request" }
          : { kind: "rejected" },
        400,
      );
    }
  } else if (refresh) {
    try {
      id = readNameRefreshId(url);
    } catch {
      return reply({ error: "invalid-refresh-id" }, 400);
    }
  } else {
    const input = readBucketReviewInput(url);
    if (!input) return reply({ error: "invalid-bucket-name" }, 400);
    id = input.name;
    startsAt = input.startsAt;
  }
  target.pathname = url.pathname;
  target.search = url.search;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  const response = await fetchUntilAborted(signal, () =>
    upstream(target, {
      method,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${keys.action}`,
        ...(post
          ? { origin: target.origin, "content-type": "application/json" }
          : {}),
      },
      ...(payload === undefined ? {} : { body: payload }),
      cache: "no-store",
      redirect: "manual",
      signal,
    }),
  );
  try {
    if (refresh && post && response.status === 400)
      return reply({ kind: "rejected", reason: "invalid-request" }, 400);
    if (action && [400, 409].includes(response.status)) {
      return reply({ kind: "rejected" }, response.status);
    }
    if (response.status === 200) {
      if (
        !/^application\/json(?:\s*;|$)/i.test(
          response.headers.get("content-type") ?? "",
        )
      ) {
        throw Error("Invalid managed response type");
      }
      const value = await boundedJson(
        response.body,
        signal,
        refresh ? 4096 : 128 * 1024,
      );
      if (refresh)
        return reply(
          post
            ? decodeNameRefreshStart(value)
            : decodeNameRefreshStatus(value, id),
          200,
        );
      if (id === undefined) throw Error("Missing bucket action identity");
      const result = action
        ? action.decode(value, id)
        : decodeBucketReview(value, id, startsAt);
      if (
        action &&
        result &&
        typeof result === "object" &&
        "kind" in result &&
        result.kind === "rejected"
      ) {
        return reply({ error: "bucket-service-unavailable" }, 503);
      }
      return reply(result, 200);
    }
    return reply({ error: "bucket-service-unavailable" }, 503);
  } finally {
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
  }
}

/** Compose same-origin owner routes for the managed artifact only. */
export async function managedProxy(
  { request, env }: ManagedPagesContext,
  upstream: typeof fetch = fetch,
): Promise<Response> {
  try {
    const keys = credentials(env);
    const site = origin(env.BERTH_HISTORY_SITE_ORIGIN);
    const target = origin(env.BERTH_BUCKET_NEON_ORIGIN);
    if (
      !/^[a-z0-9-]+\.compute\.[a-z0-9.-]+\.neon\.tech$/.test(target.hostname)
    ) {
      throw Error("Invalid managed hosting origin");
    }
    const url = new URL(request.url);
    const path = url.pathname;
    if (
      path === bucketReviewPath ||
      path === bucketNameRefreshPath ||
      actionRoutes.has(path)
    ) {
      return await bucketAction(request, url, site, target, keys, upstream);
    }
    const read = {
      BERTH_HISTORY_SITE_ORIGIN: site.origin,
      BERTH_HISTORY_ACCESS_TOKEN: keys.browser,
    };
    if (path === "/api/history" || path.startsWith("/api/history/")) {
      return await historyProxy(
        {
          request,
          env: {
            ...read,
            BERTH_HISTORY_NEON_ORIGIN: target.origin,
            BERTH_HISTORY_UPSTREAM_TOKEN: keys.read,
          },
        },
        upstream,
      );
    }
    if (path === "/api/inventory") {
      return await inventoryProxy(
        {
          request,
          env: {
            ...read,
            BERTH_INVENTORY_NEON_ORIGIN: target.origin,
            BERTH_INVENTORY_UPSTREAM_TOKEN: keys.read,
          },
        },
        upstream,
      );
    }
    if (path === "/api/retry" || path.startsWith("/api/retry/")) {
      return await retryProxy(
        {
          request,
          env: {
            BERTH_HISTORY_SITE_ORIGIN: site.origin,
            BERTH_RETRY_NEON_ORIGIN: target.origin,
          },
        },
        upstream,
      );
    }
    const allowanceEnv = {
      ...env,
      BERTH_HISTORY_SITE_ORIGIN: site.origin,
      BERTH_OCI_EVIDENCE_ACCESS_TOKEN: keys.browser,
    };
    if (path === "/api/inventory/oci-storage") {
      return await ociStorageProxy({ request, env: allowanceEnv }, upstream);
    }
    if (path === "/api/oci-allowance-evidence") {
      return await ownerEvidenceProxy({ request, env: allowanceEnv }, upstream);
    }
    return reply({ error: "not-found" }, 404);
  } catch {
    return reply({ error: "bucket-service-unavailable" }, 503);
  }
}
