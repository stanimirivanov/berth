import { setupRuntimeConfirmationWindowMs } from "../../../../contracts/setup-readiness.js";
import {
  neonTarget,
  neonTargetIdentity,
} from "../../../contracts/setup-neon.js";
import { ociTarget, ociTargetIdentity } from "../../../contracts/setup-oci.js";
import {
  type SetupCreationReadiness,
  type SetupReadiness,
  setupOperationsOrigin,
} from "../../../contracts/setup-readiness.js";
import {
  type SetupAccessBindings,
  setupOwner,
} from "../../../edge/setup-access.js";
import { setupCredentialVault } from "../../../edge/setup-credential.js";
import { neonProvider } from "../../../edge/setup-neon-provider.js";
import { readNeonSetup } from "../../../edge/setup-neon-storage.js";
import { readOciSetup } from "../../../edge/setup-oci-storage.js";
import type { SetupProviderDatabase } from "../../../edge/setup-provider-storage.js";
import {
  hasSetupRequestOrigin,
  setupJsonResponse as reply,
} from "../../../edge/setup-request.js";
import {
  type SetupTargetBindings,
  setupTargetActivation,
} from "../../../edge/setup-target.js";

/** Readiness uses the existing owner and managed target configuration. */
interface ReadinessBindings extends SetupAccessBindings, SetupTargetBindings {
  BERTH_SETUP_DB?: SetupProviderDatabase;
  BERTH_SETUP_CREDENTIAL_KEY?: string;
  BERTH_SETUP_OPERATIONS_ORIGIN?: string;
}

/** Resolve the Neon writer and match it and the verified OCI selection to the managed runtime. */
async function verifyRuntime(
  db: SetupProviderDatabase,
  env: ReadinessBindings,
  signal: AbortSignal,
  upstream: typeof fetch,
): Promise<SetupCreationReadiness> {
  const neon = setupTargetActivation(db, env, "neon", signal, upstream, {
    decode: neonTarget,
    identity: neonTargetIdentity,
  });
  const oci = setupTargetActivation(db, env, "oci", signal, upstream, {
    decode: ociTarget,
    identity: ociTargetIdentity,
  });
  const [neonRevision, ociRevision] = await Promise.all([
    neon.current(),
    oci.current(),
  ]);
  const neonSelection = neonRevision
    ? await neon.read(neonRevision)
    : await readNeonSetup(db);
  if (!neonSelection.target) {
    return "neon-target-required";
  }
  const ociSelection = ociRevision
    ? await oci.read(ociRevision)
    : await readOciSetup(db);
  if (!ociSelection.target) {
    return "oci-target-required";
  }
  if (!env.BERTH_SETUP_TARGET_ORIGIN || !env.BERTH_SETUP_TARGET_TOKEN) {
    return "managed-unavailable";
  }

  const { project, branch } = neonSelection.target;
  const writerHost = await (async () => {
    if (!neonSelection.ciphertext) return null;
    const vault = await setupCredentialVault(
      env.BERTH_SETUP_CREDENTIAL_KEY,
      "neon",
    );
    const client = neonProvider(
      await vault.open(neonSelection.ciphertext),
      signal,
      upstream,
    );
    return client.writerHost(project.id, branch.id);
  })().catch(() => null);
  if (!writerHost) {
    return "neon-access-unverified";
  }

  const saved = ociSelection.target;
  const status = await oci.confirmRuntime({
    neonRevision,
    ociRevision,
    writerHost,
    oci: {
      tenancy: saved.tenancy.id,
      region: saved.region,
      namespace: saved.namespace,
      compartment: saved.compartment.id,
    },
  });
  switch (status) {
    case "confirmed":
      return "review-available";
    case "target-mismatch":
      return "managed-target-mismatch";
    case "setup-changed":
      return "check-required";
  }
}

/** Keep retained History navigation independent of the owner-initiated runtime check. */
export async function onRequest(
  { request, env }: { request: Request; env: ReadinessBindings },
  upstream: typeof fetch = fetch,
) {
  const url = new URL(request.url);
  if (url.pathname !== "/api/setup/readiness" || url.search)
    return reply({ error: "not-found" }, 404);
  const check = request.method === "POST";
  if (!check && request.method !== "GET")
    return reply({ error: "method-not-allowed" }, 405, { allow: "GET, POST" });
  if (!hasSetupRequestOrigin(request, url.origin, check))
    return reply({ error: "forbidden" }, 403);
  const access = await setupOwner(request, env, upstream);
  if (access === "unauthorized") return reply({ error: access }, 401);
  if (access !== "owner") return reply({ error: "unavailable" }, 503);
  if (check && request.body !== null)
    return reply({ error: "invalid-request" }, 400);
  const operationsOrigin = setupOperationsOrigin(
    env.BERTH_SETUP_OPERATIONS_ORIGIN,
  );
  if (!check || !env.BERTH_SETUP_DB || !operationsOrigin) {
    return reply({
      operationsOrigin,
      creation: check ? "managed-unavailable" : "check-required",
    } satisfies SetupReadiness);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  const creation = await verifyRuntime(
    env.BERTH_SETUP_DB,
    env,
    signal,
    upstream,
  ).catch(() => "managed-unavailable" as const);
  const result: SetupReadiness =
    creation === "review-available"
      ? {
          operationsOrigin,
          creation,
          validForMs: setupRuntimeConfirmationWindowMs,
        }
      : { operationsOrigin, creation };
  return reply(result);
}
