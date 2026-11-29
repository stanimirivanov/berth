import { boundedJson } from "../../src/http/bounded-json.js";
import { decodeOwnerEvidenceResult } from "../contracts/oci-storage.js";
import {
  matches,
  type OwnerEvidenceBindings,
  origin,
  ownerEvidenceCredentials,
  readJson,
} from "./read-proxy.js";

const path = "/api/oci-allowance-evidence";

/** Route-local bindings grant recording authority separate from the allowance read. */
export interface OwnerEvidenceContext {
  request: Request;
  env: OwnerEvidenceBindings & {
    BERTH_HISTORY_SITE_ORIGIN?: string;
    BERTH_OCI_STORAGE_NEON_ORIGIN?: string;
  };
}

/** Authorize and forward one bounded owner submission to the dedicated Neon action. */
export async function ownerEvidenceProxy(
  { request, env }: OwnerEvidenceContext,
  upstream: typeof fetch = fetch,
) {
  const reply = (
    value: unknown,
    status: number,
    headers: Record<string, string> = {},
  ) =>
    Response.json(value, {
      status,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...headers,
      },
    });
  const unavailable = () => reply({ error: "oci-storage-unavailable" }, 503);
  try {
    const url = new URL(request.url);
    const site = origin(env.BERTH_HISTORY_SITE_ORIGIN);
    const fetchSite = request.headers.get("sec-fetch-site");
    if (
      url.origin !== site.origin ||
      request.headers.get("origin") !== site.origin ||
      (fetchSite !== null && fetchSite !== "same-origin")
    )
      return reply({ error: "forbidden" }, 403);
    if (url.pathname !== path || url.search)
      return reply({ error: "not-found" }, 404);
    if (request.method !== "POST")
      return reply({ error: "method-not-allowed" }, 405, { allow: "POST" });
    const service = ownerEvidenceCredentials(env);
    const target = origin(env.BERTH_OCI_STORAGE_NEON_ORIGIN);
    if (
      !service ||
      !/^[a-z0-9-]+\.compute\.[a-z0-9.-]+\.neon\.tech$/.test(target.hostname)
    )
      return unavailable();
    const authorization = request.headers.get("authorization") ?? "";
    if (
      authorization.length > 135 ||
      !(await matches(authorization, `Bearer ${service.browser}`))
    )
      return reply({ error: "unauthorized" }, 401);
    let body: unknown;
    try {
      if (
        !/^application\/json(?:\s*;|$)/i.test(
          request.headers.get("content-type") ?? "",
        )
      )
        throw Error();
      body = await boundedJson(request.body, AbortSignal.timeout(1000), 2048);
    } catch {
      return reply({ error: "invalid-evidence" }, 400);
    }
    target.pathname = path;
    const response = await upstream(target, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Bearer ${service.upstream}`,
      },
      body: JSON.stringify(body),
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
    });
    try {
      if ([200, 400, 409].includes(response.status)) {
        const result = decodeOwnerEvidenceResult(await readJson(response));
        if ((response.status === 200) === "saved" in result) {
          return reply(result, response.status);
        }
      }
      return unavailable();
    } finally {
      if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    }
  } catch {
    return unavailable();
  }
}
