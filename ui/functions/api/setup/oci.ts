import {
  isSetupOciCompartmentName,
  type OciCredential,
  type OciSetup,
  ociRecord,
  ociResource,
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
  saveOciCredential,
  saveOciTarget,
} from "../../../edge/setup-oci-storage.js";
import type { SetupProviderDatabase } from "../../../edge/setup-provider-storage.js";
import {
  hasSetupRequestOrigin,
  readSetupRequestJson,
  setupJsonResponse as reply,
} from "../../../edge/setup-request.js";

/** Bind OCI Setup to the verified owner deployment and its private credential store. */
interface OciBindings extends SetupAccessBindings {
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
  if (
    url.search &&
    (method !== "GET" ||
      url.searchParams.size !== 1 ||
      !isSetupOciCompartmentName(name))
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
    if (!input || Object.keys(input).length !== 1) {
      return reply({ error: "invalid-request" }, 400);
    }
  }

  try {
    const snapshot = await readOciSetup(db);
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
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
    /** Keep the saved identities authoritative even when a replacement key is supplied. */
    const status = async (credential: OciCredential): Promise<OciSetup> => {
      if (target && credential.tenancyId !== target.tenancy.id) {
        throw new OciAccessError("tenancy-inaccessible");
      }
      if (target && credential.region !== target.region) {
        throw new OciAccessError("home-region-mismatch");
      }
      const provider = await ociProvider(credential, signal, upstream);
      const scope = await provider.scope();
      if (target) {
        if (scope.namespace !== target.namespace) {
          throw new OciAccessError("namespace-mismatch");
        }
        return {
          state: "connected",
          pages,
          target: await provider.target(scope, target.compartment.id),
        };
      }
      return {
        state: "choose",
        pages,
        scope,
        ...(await provider.compartments(name ?? undefined)),
      };
    };

    if (method === "POST") {
      const credential = ociCredential(input?.credential);
      if (!credential) {
        return reply({ error: "invalid-request" }, 400);
      }
      const connected = await status(credential);
      const sealed = await vault.seal(JSON.stringify(credential));
      return (await saveOciCredential(db, snapshot, sealed))
        ? reply(connected)
        : reply({ error: "setup-changed" }, 409);
    }

    if (!ciphertext && !target && method === "GET") {
      return reply({ state: "unconnected", pages } satisfies OciSetup);
    }

    const credential = ciphertext
      ? await vault
          .open(ciphertext)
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
      if (target || !ciphertext || !credential) {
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
      return (await saveOciTarget(db, ciphertext, verified))
        ? reply({
            state: "connected",
            pages,
            target: verified,
          } satisfies OciSetup)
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
      return reply(await status(credential));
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
      : reply({ error: "unavailable" }, 503);
  }
}
