import {
  boundedJson,
  requestBodySignal,
} from "../../../../src/http/bounded-json.js";
import {
  isNeonId,
  type NeonSetup,
  neonRecord,
} from "../../../contracts/setup-neon.js";
import {
  type SetupAccessBindings,
  setupOwner,
} from "../../../edge/setup-access.js";
import { neonCredentialVault } from "../../../edge/setup-neon-credential.js";
import {
  NeonAccessError,
  neonProvider,
} from "../../../edge/setup-neon-provider.js";
import {
  type NeonSetupDatabase,
  readNeonSetup,
  saveNeonCredential,
  saveNeonTarget,
} from "../../../edge/setup-neon-storage.js";

/** Bind the reused owner Access boundary and Neon Setup storage. */
interface NeonBindings extends SetupAccessBindings {
  BERTH_SETUP_DB?: NeonSetupDatabase;
  BERTH_SETUP_CREDENTIAL_KEY?: string;
}

/** Keep credentials, provider errors and private state out of caches. */
function reply(value: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.set("x-content-type-options", "nosniff");
  return Response.json(value, { status, headers: responseHeaders });
}

/** Allow only same-origin requests by the verified Setup owner. */
export async function onRequest(
  { request, env }: { request: Request; env: NeonBindings },
  upstream: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/setup/neon")
    return reply({ error: "not-found" }, 404);
  const { method } = request;
  if (method !== "GET" && method !== "POST" && method !== "PUT") {
    return reply({ error: "method-not-allowed" }, 405, {
      allow: "GET, POST, PUT",
    });
  }
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (
    (origin !== null && origin !== url.origin) ||
    (method !== "GET" && origin !== url.origin) ||
    (site !== null && site !== "same-origin" && site !== "none")
  )
    return reply({ error: "forbidden" }, 403);
  const access = await setupOwner(request, env, upstream);
  if (access === "unauthorized") return reply({ error: access }, 401);
  const db = env.BERTH_SETUP_DB;
  if (access !== "owner" || !db) return reply({ error: "unavailable" }, 503);

  const requestedProject = url.searchParams.get("project");
  if (
    url.search &&
    (method !== "GET" ||
      url.searchParams.size !== 1 ||
      !isNeonId(requestedProject))
  ) {
    return reply({ error: "invalid-request" }, 400);
  }
  let input: ReturnType<typeof neonRecord>;
  if (method !== "GET") {
    if (
      !/^application\/json(?:\s*;|$)/i.test(
        request.headers.get("content-type") ?? "",
      )
    ) {
      return reply({ error: "invalid-request" }, 415);
    }
    try {
      input = neonRecord(
        await boundedJson(request.body, requestBodySignal(request, 1000), 1024),
      );
    } catch {
      return reply({ error: "invalid-request" }, 400);
    }
  }

  try {
    const vault = await neonCredentialVault(env.BERTH_SETUP_CREDENTIAL_KEY);
    const snapshot = await readNeonSetup(db);
    const { ciphertext, target } = snapshot;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
    const provider = (credential: string) =>
      neonProvider(credential, signal, upstream);
    const status = async (
      client: ReturnType<typeof provider>,
    ): Promise<NeonSetup> =>
      target
        ? {
            state: "connected",
            target: await client.target(target.project.id, target.branch.id),
          }
        : { state: "choose", projects: await client.list() };

    if (method === "POST") {
      const credential = input?.credential;
      if (
        !input ||
        Object.keys(input).length !== 1 ||
        typeof credential !== "string" ||
        !/^[!-~]{1,512}$/.test(credential)
      ) {
        return reply({ error: "invalid-request" }, 400);
      }
      const connected = await status(provider(credential));
      const sealed = await vault.seal(credential);
      return (await saveNeonCredential(db, snapshot, sealed))
        ? reply(connected)
        : reply({ error: "setup-changed" }, 409);
    }

    if (method === "PUT" || requestedProject) {
      if (target || !ciphertext) return reply({ error: "setup-changed" }, 409);
      const client = provider(await vault.open(ciphertext));
      if (requestedProject)
        return reply({ branches: await client.list(requestedProject) });
      const projectId = input?.projectId;
      const branchId = input?.branchId;
      if (
        !input ||
        Object.keys(input).length !== 2 ||
        !isNeonId(projectId) ||
        !isNeonId(branchId)
      ) {
        return reply({ error: "invalid-request" }, 400);
      }
      const verified = await client.target(projectId, branchId);
      return (await saveNeonTarget(db, ciphertext, verified))
        ? reply({ state: "connected", target: verified } satisfies NeonSetup)
        : reply({ error: "setup-changed" }, 409);
    }

    if (!ciphertext && !target)
      return reply({ state: "unconnected" } satisfies NeonSetup);
    try {
      if (!ciphertext)
        return reply({ state: "reconnect", target } satisfies NeonSetup);
      let credential: string;
      try {
        credential = await vault.open(ciphertext);
      } catch {
        return reply({ state: "reconnect", target } satisfies NeonSetup);
      }
      return reply(await status(provider(credential)));
    } catch (error) {
      return reply({
        state: error instanceof NeonAccessError ? "reconnect" : "unavailable",
        target,
      } satisfies NeonSetup);
    }
  } catch (error) {
    if (error instanceof NeonAccessError) {
      return reply({ error: error.reason }, 422);
    }
    return reply({ error: "unavailable" }, 503);
  }
}
