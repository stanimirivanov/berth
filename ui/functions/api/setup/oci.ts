import {
  isSetupOciIntent,
  type SetupOciAttempt,
  type SetupOciLedgerStatus,
  type SetupOciWindow,
} from "../../../../contracts/setup-oci-verification.js";
import { isSetupTargetRevision } from "../../../../contracts/setup-target.js";
import {
  isSetupOciCompartmentName,
  isSetupOcid,
  type OciCredential,
  type OciSetup,
  type OciSetupDraft,
  type OciTarget,
  ociRecord,
  ociResource,
  ociScope,
  ociTarget,
  setupPages,
} from "../../../contracts/setup-oci.js";
import {
  type SetupAccessBindings,
  setupOwner,
} from "../../../edge/setup-access.js";
import { setupCredentialVault } from "../../../edge/setup-credential.js";
import { ociCredential } from "../../../edge/setup-oci-signing.js";
import {
  ociAttemptStorage,
  readOciCandidate,
  readOciLegacyRevision,
  readOciSetup,
  type SetupOciCandidate,
  saveOciCandidate,
} from "../../../edge/setup-oci-storage.js";
import {
  ociVerificationBridge,
  ociVerificationClaim,
  readOciVerification,
} from "../../../edge/setup-oci-verification.js";
import type { SetupProviderDatabase } from "../../../edge/setup-provider-storage.js";
import {
  hasSetupRequestOrigin,
  readSetupRequestJson,
  setupJsonResponse as reply,
} from "../../../edge/setup-request.js";
import type { SetupTargetBindings } from "../../../edge/setup-target.js";

/** Only this owner Pages deployment can open OCI custody or reach the private bridge. */
interface OciBindings extends SetupAccessBindings, SetupTargetBindings {
  BERTH_SETUP_DB?: SetupProviderDatabase;
  BERTH_SETUP_CREDENTIAL_KEY?: string;
  BERTH_SETUP_PAGES_ACCOUNT_ID?: string;
  BERTH_SETUP_PAGES_ORIGIN?: string;
}

/** Exact saved target and key, as resolved against the pinned ledger when available. */
interface SavedOci {
  target: OciTarget | null;
  ciphertext: string | null;
  lastVerified: string | null;
}

/** Resolve a saved key/target pair atomically through the ledger's immutable publication reference. */
async function readSaved(
  db: SetupProviderDatabase,
  binding: { status: SetupOciLedgerStatus; pin: string } | undefined,
  env?: SetupTargetBindings,
): Promise<SavedOci> {
  const { status, pin } = binding ?? {};
  if (
    !binding &&
    (env?.BERTH_SETUP_TARGET_ORIGIN !== undefined ||
      env?.BERTH_SETUP_TARGET_TOKEN !== undefined ||
      (await db
        .prepare("SELECT 1 FROM berth_setup_target_authority WHERE slot = 1")
        .first()))
  ) {
    return { target: null, ciphertext: null, lastVerified: null };
  }
  if (status?.saved) {
    const saved = status.saved;
    const draft = await readOciCandidate(db, saved.candidate);
    const target =
      draft &&
      ociTarget(
        await ociAttemptStorage(db, draft, saved).read("verify-buckets"),
      );
    if (
      !draft ||
      draft.credentialVersion !== saved.credentialVersion ||
      !target ||
      target.tenancy.id !== status.tenancy ||
      target.region !== status.region ||
      target.namespace !== status.namespace ||
      target.compartment.id !== saved.compartment
    ) {
      throw new Error("Saved OCI custody is unavailable");
    }
    return {
      target,
      ciphertext: draft.ciphertext,
      lastVerified: saved.verifiedAt,
    };
  }
  const legacy =
    status?.revision && pin
      ? await readOciLegacyRevision(db, pin, status.revision)
      : await readOciSetup(db);
  return { ...legacy, lastVerified: null };
}

/** Decode the durable compartments belonging to a confirmed discovery or search read. */
function choices(value: unknown) {
  const result = ociRecord(value);
  return {
    compartments: Array.isArray(result?.compartments)
      ? result.compartments.flatMap((entry) => {
          const compartment = ociResource(entry, "compartment");
          return compartment ? [compartment] : [];
        })
      : [],
    moreCompartments: result?.moreCompartments === true,
  };
}

/** Expose draft metadata and only results with durable qualifying status. */
async function showDraft(
  db: SetupProviderDatabase,
  draft: SetupOciCandidate,
  status?: SetupOciLedgerStatus,
): Promise<OciSetupDraft> {
  const window = candidateWindow(draft, status?.window);
  const results =
    window &&
    ociAttemptStorage(db, draft, {
      window: window.id,
      attempt: window.attempt,
    });
  const discovery =
    results && window.reads["discovery-namespace"] === "ok"
      ? ociRecord(await results.read("discovery-namespace"))
      : undefined;
  const selection =
    results && window.reads["search-namespace"] === "ok"
      ? await results.read("search-namespace")
      : discovery;
  const target =
    results && window.verifiedAt
      ? ociTarget(await results.read("verify-buckets"))
      : undefined;
  return {
    candidate: draft.candidate,
    credentialVersion: draft.credentialVersion,
    intent: draft.intent,
    expectedRevision: draft.previousRevision,
    previousCompartment: draft.previousTarget?.compartment.id ?? null,
    tenancy: draft.tenancy,
    region: draft.region,
    namespace: status?.namespace ?? null,
    authority: status?.authority ?? null,
    window,
    scope: ociScope(discovery?.scope) ?? null,
    ...choices(selection),
    verifiedTarget: target ?? null,
  };
}

/** Decode an unchanged ciphertext only in the owner request, and keep it out of bridge parameters. */
async function openKey(
  vault: Awaited<ReturnType<typeof setupCredentialVault>>,
  ciphertext: string,
): Promise<OciCredential | undefined> {
  return vault
    .open(ciphertext)
    .then((value) => ociCredential(JSON.parse(value)))
    .catch(() => undefined);
}

/** Match a prebinding draft or its exact saved predecessor before spending a window. */
function matchesPredecessor(
  draft: SetupOciCandidate,
  status: SetupOciLedgerStatus,
  saved: SavedOci,
) {
  return (
    draft.tenancy === status.tenancy &&
    draft.region === status.region &&
    draft.previousRevision === status.revision &&
    draft.previousCandidate === (status.saved?.candidate ?? null) &&
    JSON.stringify(draft.previousTarget) === JSON.stringify(saved.target) &&
    (!saved.target ||
      (saved.target.tenancy.id === status.tenancy &&
        saved.target.region === status.region &&
        saved.target.namespace === status.namespace))
  );
}

/** Expose and dispatch only a window bound to the same draft, intent and predecessor. */
function candidateWindow(
  draft: SetupOciCandidate,
  window: SetupOciWindow | null | undefined,
): SetupOciWindow | null {
  return window?.credentialVersion === draft.credentialVersion &&
    window.expectedRevision === draft.previousRevision &&
    window.intent === draft.intent
    ? window
    : null;
}

/** Keep target and credential drafts durable and provider-free, including before binding. */
async function prepare(
  db: SetupProviderDatabase,
  input: Record<string, unknown>,
  saved: SavedOci,
  status: SetupOciLedgerStatus | undefined,
  vault: Awaited<ReturnType<typeof setupCredentialVault>>,
) {
  const intent = input.intent;
  if (
    !isSetupOciIntent(intent) ||
    Object.keys(input).length !== (intent === "saved-target" ? 2 : 3)
  ) {
    return { error: "invalid-request" } as const;
  }
  if (
    (intent === "first-selection") !== !saved.target ||
    (intent === "saved-target" && !saved.ciphertext)
  ) {
    return { error: "setup-changed" } as const;
  }

  const credential =
    intent === "saved-target" && saved.ciphertext
      ? await openKey(vault, saved.ciphertext)
      : ociCredential(input.credential);
  if (!credential) {
    return {
      error:
        intent === "saved-target"
          ? "credential-unavailable"
          : "invalid-request",
    } as const;
  }
  if (
    status &&
    (credential.tenancyId !== status.tenancy ||
      credential.region !== status.region)
  ) {
    return { error: "setup-changed" } as const;
  }
  if (
    saved.target &&
    (credential.tenancyId !== saved.target.tenancy.id ||
      credential.region !== saved.target.region)
  ) {
    return { error: "setup-changed" } as const;
  }
  const candidate: SetupOciCandidate = {
    candidate: crypto.randomUUID(),
    credentialVersion:
      (intent === "saved-target" && status?.saved?.credentialVersion) ||
      crypto.randomUUID(),
    intent,
    ciphertext:
      intent === "saved-target" && saved.ciphertext
        ? saved.ciphertext
        : await vault.seal(JSON.stringify(credential)),
    previousRevision: status?.revision ?? null,
    previousCandidate: status?.saved?.candidate ?? null,
    previousTarget: saved.target,
    tenancy: credential.tenancyId,
    region: credential.region,
  };
  await saveOciCandidate(db, candidate);
  return { candidate };
}

/** Use the exact staged D1 result and let PostgreSQL check proof, hold and predecessor under lock. */
async function publish(
  bridge: ReturnType<typeof ociVerificationBridge>,
  draft: SetupOciCandidate,
  identity: SetupOciAttempt,
  target: OciTarget | undefined,
) {
  if (!target) {
    return "proof-unavailable";
  }
  const result = ociRecord(
    await bridge.send({
      ...identity,
      action: "activate",
      candidate: draft.candidate,
      credentialVersion: draft.credentialVersion,
      expectedRevision: draft.previousRevision,
      previousCandidate: draft.previousCandidate,
      previousCompartment: draft.previousTarget?.compartment.id ?? null,
      region: target.region,
      namespace: target.namespace,
      compartment: target.compartment.id,
    }),
  );
  switch (result?.kind) {
    case "activated":
    case "active-operation":
    case "unresolved-write":
    case "setup-changed":
    case "proof-unavailable":
    case "drain-required":
      return result.kind;
    default:
      throw new Error("OCI Setup publication unavailable");
  }
}

/** Dispatch a single explicit action against the exact currently authorized window. */
async function perform(
  input: Record<string, unknown>,
  db: SetupProviderDatabase,
  attempt: {
    identity: SetupOciAttempt;
    draft: SetupOciCandidate;
    window: SetupOciWindow;
    status: SetupOciLedgerStatus;
    pin: string;
  },
  bridge: ReturnType<typeof ociVerificationBridge>,
  credential: OciCredential,
  requestSignal: AbortSignal,
  upstream: typeof fetch,
) {
  const { identity, draft, window, status, pin } = attempt;
  const results = ociAttemptStorage(db, draft, identity);
  /** Run only the bounded read identified by its PostgreSQL step name. */
  const read = (
    step: Parameters<typeof ociVerificationClaim>[1],
    work: Parameters<typeof readOciVerification>[7],
    compartment?: string,
  ) =>
    readOciVerification(
      bridge,
      ociVerificationClaim(identity, step, compartment),
      draft,
      credential,
      status.namespace,
      requestSignal,
      upstream,
      work,
    );
  if (input.action === "discover") {
    if (
      draft.intent !== "first-selection" &&
      draft.intent !== "replace-target"
    ) {
      return "invalid-request";
    }
    const result = await read("discovery-namespace", async (provider) => {
      const scope = await provider.scope(status.namespace);
      const selection = await provider.compartments();
      if (
        !(await results.write("discovery-namespace", { scope, ...selection }))
      ) {
        throw new Error("OCI discovery changed");
      }
    });
    return result.reason;
  }
  if (input.action === "search") {
    if (
      (draft.intent !== "first-selection" &&
        draft.intent !== "replace-target") ||
      !isSetupOciCompartmentName(input.name)
    ) {
      return "invalid-request";
    }
    const name = input.name;
    const result = await read("search-namespace", async (provider) => {
      if (
        !(await results.write(
          "search-namespace",
          await provider.compartments(name),
        ))
      ) {
        throw new Error("OCI search changed");
      }
    });
    return result.reason;
  }

  const compartment =
    draft.intent === "first-selection" || draft.intent === "replace-target"
      ? input.compartment
      : draft.previousTarget?.compartment.id;
  if (
    !isSetupOcid(compartment, "compartment") ||
    (window.compartment && window.compartment !== compartment)
  ) {
    return "invalid-request";
  }
  // A concurrent final verification cannot pick a different compartment for this attempt.
  if (!(await results.write("selection", { compartment }))) {
    return "setup-changed";
  }
  const namespace = await read("verify-namespace", async () => {});
  if (namespace.kind !== "recorded") {
    return namespace.reason;
  }
  const buckets = await read(
    "verify-buckets",
    async (provider, signal) => {
      const discovered = ociScope(
        ociRecord(await results.read("discovery-namespace"))?.scope,
      );
      const scope =
        discovered ??
        draft.previousTarget ??
        (await provider.scope(status.namespace));
      const target = await provider.target(scope, compartment);
      signal.throwIfAborted();
      if (
        !(await results.write("verify-buckets", target)) ||
        !(await results.stageTarget(pin, target))
      ) {
        throw new Error("OCI target changed");
      }
    },
    compartment,
  );
  if (buckets.kind !== "recorded") {
    return buckets.reason;
  }
  if (draft.intent === "saved-target") {
    const kind = await publish(
      bridge,
      draft,
      identity,
      ociTarget(await results.read("verify-buckets")),
    );
    if (kind !== "activated") {
      return kind;
    }
  }
  return undefined;
}

/** Owner GET is provider-free. Mutations can dispatch only through the bound ledger window. */
export async function onRequest(
  { request, env }: { request: Request; env: OciBindings },
  upstream: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/setup/oci") {
    return reply({ error: "not-found" }, 404);
  }
  const post = request.method === "POST";
  if (!post && request.method !== "GET") {
    return reply({ error: "method-not-allowed" }, 405, { allow: "GET, POST" });
  }
  if (!hasSetupRequestOrigin(request, url.origin, post)) {
    return reply({ error: "forbidden" }, 403);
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
  if (access !== "owner" || !pages) {
    return reply({ error: "unavailable" }, 503);
  }
  if (url.origin !== pages.origin) {
    return reply({ error: "forbidden" }, 403);
  }
  if (url.search) {
    return reply({ error: "invalid-request" }, 400);
  }
  const statusHeader = post ? undefined : { "x-berth-oci-setup": "held-v1" };
  const unavailable = () =>
    reply(
      {
        pages,
        target: null,
        lastVerified: null,
        managed: "unavailable",
        reason: "custody-unavailable",
        draft: null,
      } satisfies OciSetup,
      200,
      statusHeader,
    );
  if (!db) {
    return post ? reply({ error: "custody-unavailable" }, 503) : unavailable();
  }

  try {
    let input: Record<string, unknown> | undefined;
    if (post) {
      const body = await readSetupRequestJson(request, 10 * 1024);
      if ("errorStatus" in body) {
        return reply({ error: "invalid-request" }, body.errorStatus);
      }
      input = ociRecord(body.value);
      if (!input || typeof input.action !== "string") {
        return reply({ error: "invalid-request" }, 400);
      }
    }
    const requested =
      input && "candidate" in input ? input.candidate : undefined;
    if (requested !== undefined && !isSetupTargetRevision(requested)) {
      return reply({ error: "invalid-request" }, 400);
    }
    const draft = await readOciCandidate(db, requested);
    const bridge = ociVerificationBridge(
      db,
      env,
      AbortSignal.timeout(post ? 30_000 : 5_000),
      upstream,
    );
    const binding = await bridge
      .status(draft?.candidate)
      .catch(() => undefined);
    const saved = await readSaved(db, binding, env);
    const vault = await setupCredentialVault(
      env.BERTH_SETUP_CREDENTIAL_KEY,
      "oci",
    ).catch(() => undefined);

    /** Project saved and staged status without opening a connection to OCI. */
    const statusReply = async (
      candidate = draft,
      context = binding,
      current = saved,
      failure?: OciSetup["reason"],
    ) =>
      reply(
        {
          pages,
          target: current.target,
          lastVerified: current.lastVerified,
          managed: context ? "available" : "unavailable",
          ...((failure || !vault) && {
            reason: failure ?? "custody-unavailable",
          }),
          draft: candidate && (await showDraft(db, candidate, context?.status)),
        } satisfies OciSetup,
        200,
        statusHeader,
      );

    if (!input) {
      return await statusReply();
    }
    if (!vault) {
      return reply({ error: "custody-unavailable" }, 503);
    }
    if (input.action === "draft") {
      const result = await prepare(db, input, saved, binding?.status, vault);
      if ("error" in result) {
        return reply(
          { error: result.error },
          result.error === "invalid-request" ? 400 : 409,
        );
      }
      const context = binding && {
        ...binding,
        status: { ...binding.status, window: null },
      };
      return await statusReply(result.candidate, context);
    }
    if (!binding) {
      return reply({ error: "managed-unavailable" }, 503);
    }
    if (
      !isSetupTargetRevision(input.candidate) ||
      !isSetupTargetRevision(input.window) ||
      !isSetupTargetRevision(input.attempt) ||
      !draft
    ) {
      return reply({ error: "invalid-request" }, 400);
    }
    const identity = {
      authority: binding.status.authority,
      window: input.window,
      attempt: input.attempt,
    };
    if (input.action === "activate") {
      if (Object.keys(input).length !== 4) {
        return reply({ error: "invalid-request" }, 400);
      }
      const staged = ociTarget(
        await ociAttemptStorage(db, draft, identity).read("verify-buckets"),
      );
      const kind = await publish(bridge, draft, identity, staged);
      if (kind !== "activated") {
        return reply({ error: kind }, 409);
      }
    } else {
      const window = candidateWindow(draft, binding.status.window);
      if (
        window?.id !== identity.window ||
        window.attempt !== identity.attempt
      ) {
        return reply({ error: "window-required" }, 409);
      }
      if (input.action === "seal" && Object.keys(input).length === 4) {
        await bridge.send({ ...identity, action: "seal" });
      } else {
        const selecting =
          draft.intent === "first-selection" ||
          draft.intent === "replace-target";
        if (
          !(
            ((input.action === "discover" ||
              (input.action === "verify" && !selecting)) &&
              Object.keys(input).length === 4) ||
            ((input.action === "search" ||
              (input.action === "verify" && selecting)) &&
              Object.keys(input).length === 5)
          )
        ) {
          return reply({ error: "invalid-request" }, 400);
        }
        if (!matchesPredecessor(draft, binding.status, saved)) {
          if (window.state === "activated") {
            return await statusReply();
          }
          return reply({ error: "setup-changed" }, 409);
        }
        if (
          input.action === "verify" &&
          draft.intent === "saved-target" &&
          (window.state === "verified" || window.state === "ready")
        ) {
          const staged = ociTarget(
            await ociAttemptStorage(db, draft, identity).read("verify-buckets"),
          );
          const kind = await publish(bridge, draft, identity, staged);
          if (kind !== "activated") {
            return reply({ error: kind }, 409);
          }
        } else if (window.state === "open") {
          const credential = await openKey(vault, draft.ciphertext);
          if (
            !credential ||
            credential.tenancyId !== binding.status.tenancy ||
            credential.region !== binding.status.region
          ) {
            return reply({ error: "credential-unavailable" }, 409);
          }
          const failure = await perform(
            input,
            db,
            { ...binding, identity, draft, window },
            bridge,
            credential,
            request.signal,
            upstream,
          );
          switch (failure) {
            case "invalid-request":
              return reply({ error: failure }, 400);
            case "setup-changed":
            case "proof-unavailable":
            case "drain-required":
            case "active-operation":
            case "unresolved-write":
              return reply({ error: failure }, 409);
            default: {
              const fresh = await bridge.status(draft.candidate);
              return await statusReply(
                draft,
                fresh,
                await readSaved(db, fresh),
                failure,
              );
            }
          }
        }
      }
    }
    const fresh = await bridge.status(draft.candidate);
    return await statusReply(draft, fresh, await readSaved(db, fresh));
  } catch {
    return post ? reply({ error: "unavailable" }, 503) : unavailable();
  }
}
