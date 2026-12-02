import { isSetupTargetRevision } from "../../../../contracts/setup-target.js";
import {
  isNeonId,
  type NeonSetup,
  type NeonTarget,
  neonRecord,
  neonTarget,
  neonTargetIdentity,
} from "../../../contracts/setup-neon.js";
import {
  type SetupAccessBindings,
  setupOwner,
} from "../../../edge/setup-access.js";
import { setupCredentialVault } from "../../../edge/setup-credential.js";
import {
  NeonAccessError,
  neonProvider,
} from "../../../edge/setup-neon-provider.js";
import {
  readNeonSetup,
  refreshNeonTarget,
  saveNeonCredential,
  saveNeonTarget,
} from "../../../edge/setup-neon-storage.js";
import type { SetupProviderDatabase } from "../../../edge/setup-provider-storage.js";
import {
  hasSetupRequestOrigin,
  readSetupRequestJson,
  setupJsonResponse as reply,
} from "../../../edge/setup-request.js";
import {
  matchesSetupTargetIdentity,
  type SetupTargetBindings,
  SetupTargetUnavailable,
  setupTargetActivation,
} from "../../../edge/setup-target.js";

/** Bind the reused owner Access boundary and Neon Setup storage. */
interface NeonBindings extends SetupAccessBindings, SetupTargetBindings {
  BERTH_SETUP_DB?: SetupProviderDatabase;
  BERTH_SETUP_CREDENTIAL_KEY?: string;
}

/** Allow only same-origin requests by the verified Setup owner. */
export async function onRequest(
  { request, env }: { request: Request; env: NeonBindings },
  upstream: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/setup/neon") {
    return reply({ error: "not-found" }, 404);
  }
  const { method } = request;
  if (method !== "GET" && method !== "POST" && method !== "PUT") {
    return reply({ error: "method-not-allowed" }, 405, {
      allow: "GET, POST, PUT",
    });
  }
  if (!hasSetupRequestOrigin(request, url.origin, method !== "GET")) {
    return reply({ error: "forbidden" }, 403);
  }
  const access = await setupOwner(request, env, upstream);
  if (access === "unauthorized") return reply({ error: access }, 401);
  const db = env.BERTH_SETUP_DB;
  if (access !== "owner" || !db) return reply({ error: "unavailable" }, 503);

  const requestedProject = url.searchParams.get("project");
  const requestedDraft = url.searchParams.get("draft");
  if (
    url.search &&
    (method !== "GET" ||
      !isNeonId(requestedProject) ||
      url.searchParams.size !== (requestedDraft === null ? 1 : 2) ||
      (requestedDraft !== null && !isSetupTargetRevision(requestedDraft)))
  ) {
    return reply({ error: "invalid-request" }, 400);
  }
  let input: ReturnType<typeof neonRecord>;
  if (method !== "GET") {
    const body = await readSetupRequestJson(request, 1024);
    if ("errorStatus" in body) {
      return reply({ error: "invalid-request" }, body.errorStatus);
    }
    input = neonRecord(body.value);
  }

  try {
    const vault = await setupCredentialVault(
      env.BERTH_SETUP_CREDENTIAL_KEY,
      "neon",
    );
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
    const activation = setupTargetActivation(
      db,
      env,
      "neon",
      signal,
      upstream,
      {
        decode: neonTarget,
        identity: neonTargetIdentity,
      },
    );
    const revision = await activation.current();
    const activated = revision && (await activation.read(revision));
    const snapshot = activated || (await readNeonSetup(db));
    const { ciphertext, target } = snapshot;
    const provider = (credential: string) =>
      neonProvider(credential, signal, upstream);
    /** Verify the active identities, or load choices before a branch has been selected. */
    const status = async (
      client: ReturnType<typeof provider>,
    ): Promise<NeonSetup> =>
      target
        ? {
            state: "connected",
            target: await client.target(target.project.id, target.branch.id),
          }
        : { state: "choose", projects: await client.list() };
    /** Keep a verified rename or credential rotation on the same target revision. */
    const refresh = async (verified: NeonTarget, sealed: string) => {
      if (revision && activated) {
        if (!(await activation.refresh(revision, activated, sealed, verified)))
          return false;
      } else {
        if (
          sealed !== ciphertext &&
          !(await saveNeonCredential(db, snapshot, sealed))
        )
          return false;
        if (target) await refreshNeonTarget(db, target, sealed, verified);
      }
      return (await activation.current()) === revision;
    };

    if (method === "POST") {
      const preparing = input && "candidateCredential" in input;
      const credential = preparing
        ? input?.candidateCredential
        : input?.credential;
      if (
        !input ||
        Object.keys(input).length !== 1 + Number("expectedTarget" in input) ||
        typeof credential !== "string" ||
        !/^[!-~]{1,512}$/.test(credential)
      ) {
        return reply({ error: "invalid-request" }, 400);
      }
      if (
        !matchesSetupTargetIdentity(
          target && neonTargetIdentity(target),
          input.expectedTarget,
        ) ||
        (preparing && !target)
      ) {
        return reply({ error: "setup-changed" }, 409);
      }
      if (preparing) {
        const projects = await provider(credential).list();
        if ((await activation.current()) !== revision)
          return reply({ error: "setup-changed" }, 409);
        const draft = await activation.prepare(
          revision,
          await vault.seal(credential),
        );
        return reply({ state: "choose", projects, draft } satisfies NeonSetup);
      }
      const connected = await status(provider(credential));
      const sealed = await vault.seal(credential);
      const saved =
        connected.state === "connected"
          ? await refresh(connected.target, sealed)
          : await saveNeonCredential(db, snapshot, sealed);
      return saved ? reply(connected) : reply({ error: "setup-changed" }, 409);
    }

    if (method === "PUT" || requestedProject) {
      const draft =
        method === "PUT" ? input?.draft : (requestedDraft ?? undefined);
      if (draft !== undefined && !isSetupTargetRevision(draft)) {
        return reply({ error: "invalid-request" }, 400);
      }
      const sealed = draft
        ? await activation.draft(draft, revision)
        : ciphertext;
      if (Boolean(target) !== Boolean(draft) || !sealed)
        return reply({ error: "setup-changed" }, 409);
      const client = provider(await vault.open(sealed));
      if (requestedProject) {
        return reply({ branches: await client.list(requestedProject) });
      }
      const projectId = input?.projectId;
      const branchId = input?.branchId;
      if (
        !input ||
        Object.keys(input).length !== (draft ? 3 : 2) ||
        !isNeonId(projectId) ||
        !isNeonId(branchId)
      ) {
        return reply({ error: "invalid-request" }, 400);
      }
      const verified = await client.target(projectId, branchId);
      const connected = {
        state: "connected",
        target: verified,
      } satisfies NeonSetup;
      if (!target) {
        return (await saveNeonTarget(db, sealed, verified))
          ? reply(connected)
          : reply({ error: "setup-changed" }, 409);
      }
      if (!draft) return reply({ error: "setup-changed" }, 409);
      if (target.project.id === projectId && target.branch.id === branchId) {
        if (!(await refresh(verified, sealed)))
          return reply({ error: "setup-changed" }, 409);
        await activation.retireDraft(draft);
        return reply(connected);
      }
      const kind = await activation.activate(revision, draft, sealed, verified);
      return kind === "activated"
        ? reply(connected)
        : reply({ error: kind }, 409);
    }

    if (!ciphertext && !target) {
      return reply({ state: "unconnected" } satisfies NeonSetup);
    }
    try {
      const credential = ciphertext
        ? await vault.open(ciphertext).catch(() => undefined)
        : undefined;
      if (!ciphertext || !credential)
        return reply({ state: "reconnect", target } satisfies NeonSetup);
      const connected = await status(provider(credential));
      if (
        target &&
        connected.state === "connected" &&
        (target.project.name !== connected.target.project.name ||
          target.branch.name !== connected.target.branch.name)
      ) {
        await refresh(connected.target, ciphertext);
      }
      return reply(connected);
    } catch (error) {
      return reply({
        state: error instanceof NeonAccessError ? "reconnect" : "unavailable",
        target,
      } satisfies NeonSetup);
    }
  } catch (error) {
    if (error instanceof NeonAccessError)
      return reply({ error: error.reason }, 422);
    return reply(
      {
        error:
          error instanceof SetupTargetUnavailable
            ? "activation-unavailable"
            : "unavailable",
      },
      503,
    );
  }
}
