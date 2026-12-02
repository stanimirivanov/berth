import { isSetupTargetRevision } from "../../../../contracts/setup-target.js";
import {
  isSetupOciCompartmentName,
  type OciCredential,
  type OciSetup,
  type OciTarget,
  ociRecord,
  ociResource,
  ociTarget,
  ociTargetIdentity,
  setupPages,
} from "../../../contracts/setup-oci.js";
import {
  type SetupAccessBindings,
  setupOwner,
} from "../../../edge/setup-access.js";
import { setupCredentialVault } from "../../../edge/setup-credential.js";
import {
  OciAccessError,
  ociProvider,
} from "../../../edge/setup-oci-provider.js";
import { ociCredential } from "../../../edge/setup-oci-signing.js";
import {
  readOciSetup,
  refreshOciTarget,
  saveOciCredential,
  saveOciTarget,
} from "../../../edge/setup-oci-storage.js";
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

/** Bind OCI Setup to the verified owner deployment and its private credential store. */
interface OciBindings extends SetupAccessBindings, SetupTargetBindings {
  BERTH_SETUP_DB?: SetupProviderDatabase;
  BERTH_SETUP_CREDENTIAL_KEY?: string;
  BERTH_SETUP_PAGES_ACCOUNT_ID?: string;
  BERTH_SETUP_PAGES_ORIGIN?: string;
}

/** Allow only same-origin owner access to bounded OCI discovery and scope selection. */
export async function onRequest(
  { request, env }: { request: Request; env: OciBindings },
  upstream: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/setup/oci") {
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
  const name = url.searchParams.get("name");
  const requestedDraft = url.searchParams.get("draft");
  if (
    url.search &&
    (method !== "GET" ||
      url.searchParams.size !==
        Number(name !== null) + Number(requestedDraft !== null) ||
      (name !== null && !isSetupOciCompartmentName(name)) ||
      (requestedDraft !== null && !isSetupTargetRevision(requestedDraft)))
  ) {
    return reply({ error: "invalid-request" }, 400);
  }
  const access = await setupOwner(request, env, upstream);
  if (access === "unauthorized") {
    return reply({ error: access }, 401);
  }
  const db = env.BERTH_SETUP_DB;
  const pages = setupPages({
    accountId: env.BERTH_SETUP_PAGES_ACCOUNT_ID,
    origin: env.BERTH_SETUP_PAGES_ORIGIN,
  });
  if (access !== "owner" || !db || !pages) {
    return reply({ error: "unavailable" }, 503);
  }
  if (url.origin !== pages.origin) {
    return reply({ error: "forbidden" }, 403);
  }

  let input: ReturnType<typeof ociRecord>;
  if (method !== "GET") {
    const body = await readSetupRequestJson(request, 10 * 1024);
    if ("errorStatus" in body) {
      return reply({ error: "invalid-request" }, body.errorStatus);
    }
    input = ociRecord(body.value);
    const optional = method === "PUT" ? "draft" : "expectedTarget";
    if (!input || Object.keys(input).length !== 1 + Number(optional in input)) {
      return reply({ error: "invalid-request" }, 400);
    }
  }

  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
    const activation = setupTargetActivation(db, env, "oci", signal, upstream, {
      decode: ociTarget,
      identity: ociTargetIdentity,
    });
    const revision = await activation.current();
    const activated = revision && (await activation.read(revision));
    const snapshot = activated || (await readOciSetup(db));
    const { ciphertext, target } = snapshot;
    const vault = await setupCredentialVault(
      env.BERTH_SETUP_CREDENTIAL_KEY,
      "oci",
    ).catch(() => undefined);
    if (!vault) {
      return method === "GET"
        ? reply({
            state: "unavailable",
            pages,
            target,
            reason: "custody-unavailable",
          } satisfies OciSetup)
        : reply({ error: "custody-unavailable" }, 503);
    }
    /** Discover a candidate scope without modifying the saved key or compartment. */
    const choices = async (
      credential: OciCredential,
      draft?: string,
    ): Promise<OciSetup> => {
      const client = await ociProvider(credential, signal, upstream);
      return {
        state: "choose",
        pages,
        scope: await client.scope(),
        ...(await client.compartments(name ?? undefined)),
        ...(draft && { draft }),
      };
    };
    /** Verify replacement keys against every part of the current identity. */
    const status = async (credential: OciCredential): Promise<OciSetup> => {
      if (!target) return choices(credential);
      if (credential.tenancyId !== target.tenancy.id) {
        throw new OciAccessError("tenancy-inaccessible");
      }
      if (credential.region !== target.region) {
        throw new OciAccessError("home-region-mismatch");
      }
      const provider = await ociProvider(credential, signal, upstream);
      const scope = await provider.scope();
      if (scope.namespace !== target.namespace) {
        throw new OciAccessError("namespace-mismatch");
      }
      return {
        state: "connected",
        pages,
        target: await provider.target(scope, target.compartment.id),
      };
    };
    /** Update labels or key custody on the same verified scope. */
    const refresh = async (verified: OciTarget, sealed: string) => {
      if (revision && activated) {
        if (!(await activation.refresh(revision, activated, sealed, verified)))
          return false;
      } else {
        if (
          sealed !== ciphertext &&
          !(await saveOciCredential(db, snapshot, sealed))
        )
          return false;
        if (target) await refreshOciTarget(db, snapshot, sealed, verified);
      }
      return (await activation.current()) === revision;
    };

    if (method === "POST") {
      const preparing = input && "candidateCredential" in input;
      const credential = ociCredential(
        preparing ? input?.candidateCredential : input?.credential,
      );
      if (!credential) {
        return reply({ error: "invalid-request" }, 400);
      }
      if (
        !matchesSetupTargetIdentity(
          target && ociTargetIdentity(target),
          input?.expectedTarget,
        ) ||
        (preparing && !target)
      ) {
        return reply({ error: "setup-changed" }, 409);
      }
      if (preparing) {
        const candidate = await choices(credential);
        if ((await activation.current()) !== revision)
          return reply({ error: "setup-changed" }, 409);
        const draft = await activation.prepare(
          revision,
          await vault.seal(JSON.stringify(credential)),
        );
        return reply({ ...candidate, draft });
      }
      const connected = await status(credential);
      const sealed = await vault.seal(JSON.stringify(credential));
      return (
        connected.state === "connected"
          ? await refresh(connected.target, sealed)
          : await saveOciCredential(db, snapshot, sealed)
      )
        ? reply(connected)
        : reply({ error: "setup-changed" }, 409);
    }

    if (!ciphertext && !target && method === "GET") {
      return reply({ state: "unconnected", pages } satisfies OciSetup);
    }

    const draft =
      method === "PUT" ? input?.draft : (requestedDraft ?? undefined);
    if (draft !== undefined && !isSetupTargetRevision(draft)) {
      return reply({ error: "invalid-request" }, 400);
    }
    const sealed = draft ? await activation.draft(draft, revision) : ciphertext;
    const credential = sealed
      ? await vault
          .open(sealed)
          .then((value) => ociCredential(JSON.parse(value)))
          .catch(() => undefined)
      : undefined;
    if (method === "PUT") {
      const submitted = ociRecord(input?.compartment);
      const compartment = ociResource(submitted, "compartment");
      if (
        !submitted ||
        Object.keys(submitted).length !== 2 ||
        !compartment ||
        !isSetupOciCompartmentName(compartment.name)
      ) {
        return reply({ error: "invalid-request" }, 400);
      }
      if (Boolean(target) !== Boolean(draft) || !sealed || !credential) {
        return reply({ error: "setup-changed" }, 409);
      }
      const provider = await ociProvider(credential, signal, upstream);
      const scope = await provider.scope();
      const { compartments } = await provider.compartments(compartment.name);
      if (!compartments.some(({ id }) => id === compartment.id)) {
        throw new OciAccessError("target-inaccessible");
      }
      const verified = await provider.target(scope, compartment.id);
      if (verified.compartment.name !== compartment.name) {
        throw new OciAccessError("target-inaccessible");
      }
      const connected = {
        state: "connected",
        pages,
        target: verified,
      } satisfies OciSetup;
      if (!target) {
        return (await saveOciTarget(db, sealed, verified))
          ? reply(connected)
          : reply({ error: "setup-changed" }, 409);
      }
      if (!draft) return reply({ error: "setup-changed" }, 409);
      if (
        matchesSetupTargetIdentity(
          ociTargetIdentity(target),
          ociTargetIdentity(verified),
        )
      ) {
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

    if (draft) {
      return target && credential
        ? reply(await choices(credential, draft))
        : reply({ error: "setup-changed" }, 409);
    }

    if (!credential) {
      return reply({
        state: "reconnect",
        pages,
        target,
        reason: "credential-unavailable",
      } satisfies OciSetup);
    }
    try {
      const connected = await status(credential);
      if (
        target &&
        ciphertext &&
        connected.state === "connected" &&
        (target.tenancy.name !== connected.target.tenancy.name ||
          target.compartment.name !== connected.target.compartment.name)
      ) {
        await refresh(connected.target, ciphertext);
      }
      return reply(connected);
    } catch (error) {
      return reply(
        error instanceof OciAccessError
          ? ({
              state: "reconnect",
              pages,
              target,
              reason: error.reason,
            } satisfies OciSetup)
          : ({
              state: "unavailable",
              pages,
              target,
              reason: "provider-unavailable",
            } satisfies OciSetup),
      );
    }
  } catch (error) {
    return error instanceof OciAccessError
      ? reply({ error: error.reason }, 422)
      : reply(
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
