import {
  boundedJson,
  requestBodySignal,
} from "../../../src/http/bounded-json.js";
import { setupDraft } from "../../contracts/setup.js";
import {
  type SetupAccessBindings,
  setupOwner,
} from "../../edge/setup-access.js";

/** The D1 operations used to read and save a Setup draft. */
interface DraftDatabase {
  prepare(query: string): {
    first<T>(): Promise<T | null>;
    run(): Promise<{ success: boolean }>;
  };
}

/** Bind the independent Setup database alongside the Access application. */
interface SetupBindings extends SetupAccessBindings {
  BERTH_SETUP_DB?: DraftDatabase;
}

/** Keep private Setup responses out of browser and intermediary caches. */
function reply(
  value: unknown,
  status: number,
  headers?: HeadersInit,
): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.set("x-content-type-options", "nosniff");
  return Response.json(value, { status, headers: responseHeaders });
}

/** Authenticate the Setup API before consulting its bindings. */
export async function onRequest(
  { request, env }: { request: Request; env: SetupBindings },
  upstream?: typeof fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/setup" || url.search)
    return reply({ error: "not-found" }, 404);
  const save = request.method === "PUT";
  if (!save && request.method !== "GET") {
    return reply({ error: "method-not-allowed" }, 405, { allow: "GET, PUT" });
  }
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (
    (origin !== null && origin !== url.origin) ||
    (save && origin !== url.origin) ||
    (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none")
  ) {
    return reply({ error: "forbidden" }, 403);
  }
  const access = await setupOwner(request, env, upstream);
  if (access === "unauthorized") return reply({ error: access }, 401);
  const db = env.BERTH_SETUP_DB;
  if (access !== "owner" || !db) return reply({ error: "unavailable" }, 503);
  if (!save) {
    try {
      const row = await db
        .prepare("SELECT stage FROM berth_setup_draft WHERE slot = 1")
        .first<unknown>();
      const draft = row === null ? null : setupDraft(row);
      if (draft !== undefined) return reply({ draft }, 200);
    } catch {
      // D1 errors may contain underlying database details.
    }
    return reply({ error: "unavailable" }, 503);
  }
  if (
    !/^application\/json(?:\s*;|$)/i.test(
      request.headers.get("content-type") ?? "",
    )
  ) {
    return reply({ error: "invalid-draft" }, 415);
  }
  let draft: ReturnType<typeof setupDraft>;
  try {
    draft = setupDraft(
      await boundedJson(request.body, requestBodySignal(request, 1000), 128),
    );
  } catch {
    return reply({ error: "invalid-draft" }, 400);
  }
  if (!draft) return reply({ error: "invalid-draft" }, 400);
  try {
    const saved = await db
      .prepare(
        "INSERT INTO berth_setup_draft (slot, stage) VALUES (1, 'started') ON CONFLICT(slot) DO NOTHING",
      )
      .run();
    if (saved.success) return reply({ draft }, 200);
  } catch {
    // Keep storage details out of the response.
  }
  return reply({ error: "unavailable" }, 503);
}
