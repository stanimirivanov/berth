import {
  boundedJson,
  fetchUntilAborted,
} from "../../../src/http/bounded-json.js";
import {
  d1FixtureAction,
  d1FixturePath,
  d1FixtureRead,
  d1FixtureResult,
} from "../../contracts/d1-fixture.js";
import { matches } from "../../edge/read-proxy.js";

/** Canonical browser origin checked by the fixture Pages handler. */
export const d1FixtureSite = "https://berth-d1.fixture";
/** Canonical synthetic Neon destination translated to loopback by the local harness. */
export const d1FixtureNeon = "https://berth-d1-fixture.compute.local.neon.tech";

/** Bind three distinct synthetic credentials exclusively in the local harness. */
interface D1FixtureContext {
  request: Request;
  env: {
    BERTH_D1_FIXTURE_BROWSER?: string;
    BERTH_D1_FIXTURE_READ?: string;
    BERTH_D1_FIXTURE_ACTION?: string;
  };
}

/** Keep fixture replies uncached and avoid disclosing upstream diagnostics. */
function reply(value: unknown, status: number) {
  return Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Authorize one fixture request. The staged handler has no ambient upstream transport. */
export async function onRequest(
  { request, env }: D1FixtureContext,
  upstream?: typeof fetch | undefined,
): Promise<Response> {
  const url = new URL(request.url);
  const {
    BERTH_D1_FIXTURE_BROWSER: browser,
    BERTH_D1_FIXTURE_READ: read,
    BERTH_D1_FIXTURE_ACTION: action,
  } = env;
  if (url.pathname !== d1FixturePath) {
    return reply({ error: "not-found" }, 404);
  }
  if (
    !browser ||
    !read ||
    !action ||
    ![browser, read, action].every((token) =>
      /^[A-Za-z0-9_-]{32,128}$/.test(token),
    ) ||
    new Set([browser, read, action]).size !== 3
  ) {
    return reply({ error: "fixture-unavailable" }, 503);
  }
  const submit = request.method === "POST";
  if (!submit && request.method !== "GET") {
    return reply({ error: "method-not-allowed" }, 405);
  }
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (
    url.origin !== d1FixtureSite ||
    (submit
      ? origin !== d1FixtureSite
      : origin !== null && origin !== d1FixtureSite) ||
    (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none")
  ) {
    return reply({ error: "forbidden" }, 403);
  }
  const bearer = request.headers.get("authorization") ?? "";
  if (bearer.length > 135 || !(await matches(bearer, `Bearer ${browser}`))) {
    return reply({ error: "unauthorized" }, 401);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  const command = await (async () => {
    try {
      return submit
        ? !url.search &&
            request.headers.get("content-type") === "application/json" &&
            d1FixtureAction(await boundedJson(request.body, signal, 128))
        : d1FixtureRead(url);
    } catch {
      return null;
    }
  })();
  try {
    if (!command) {
      return reply({ kind: "rejected" }, 400);
    }
    if (!upstream) {
      return reply({ error: "fixture-unavailable" }, 503);
    }
    const target = new URL(url.pathname + url.search, d1FixtureNeon);
    const response = await fetchUntilAborted(signal, () =>
      upstream(target, {
        method: request.method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${submit ? action : read}`,
          ...(submit
            ? { "content-type": "application/json", origin: d1FixtureNeon }
            : {}),
        },
        ...(submit ? { body: JSON.stringify(command) } : {}),
        cache: "no-store",
        redirect: "manual",
        signal,
      }),
    );
    try {
      if (response.status === 404 && command.action === "history") {
        return reply({ error: "not-found" }, 404);
      }
      if (response.status === 409 && submit) {
        return reply({ kind: "rejected" }, 409);
      }
      if (response.status !== 200) {
        return reply({ error: "fixture-unavailable" }, 503);
      }
      if (
        !/^application\/json(?:\s*;|$)/i.test(
          response.headers.get("content-type") ?? "",
        )
      ) {
        return reply({ error: "fixture-unavailable" }, 503);
      }
      return reply(
        d1FixtureResult(
          await boundedJson(response.body, signal, 128 * 1024),
          command,
        ),
        200,
      );
    } finally {
      if (!response.bodyUsed) {
        void response.body?.cancel().catch(() => {});
      }
    }
  } catch {
    return reply({ error: "fixture-unavailable" }, 503);
  }
}
