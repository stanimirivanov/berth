import { createHash, timingSafeEqual } from "node:crypto";
import {
  decodeSetupOciBridgeCommand,
  type SetupOciBridgeCommand,
  setupOciVerificationPath,
} from "../../contracts/setup-oci-verification.ts";
import {
  decodeSetupRuntimeEvidence,
  type SetupRuntimeEvidence,
  type SetupRuntimeStatus,
  setupRuntimeReadinessPath,
} from "../../contracts/setup-readiness.ts";
import {
  isSetupTargetAuthority,
  isSetupTargetProvider,
  isSetupTargetRevision,
  type SetupTargetActivation,
  type SetupTargetActivationKind,
  type SetupTargetProvider,
  setupTargetPath,
} from "../../contracts/setup-target.ts";
import { boundedJson, requestBodySignal } from "../http/bounded-json.ts";

/** Private activation needs only a coordinator read and an atomic publish decision. */
interface SetupTargetStore {
  /** Resolve the active pointer and its stable ledger identity. */
  read(
    provider: SetupTargetProvider,
  ): Promise<{ authority: string; revision: string | null }>;
  /** Publish the verified revision only while the observed predecessor and ledger remain current. */
  activate(input: SetupTargetActivation): Promise<SetupTargetActivationKind>;
  /** Only a separately bound verification login can settle held OCI sends. */
  verifyOci?(command: SetupOciBridgeCommand): Promise<unknown>;
  /** Confirm the exact selected targets and current revision pair for this runtime. */
  confirm(input: SetupRuntimeEvidence): Promise<SetupRuntimeStatus>;
}

/** Decode only the expected identities for the immutable Setup revision. */
function activation(value: unknown): SetupTargetActivation | undefined {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 4 &&
    "authority" in value &&
    isSetupTargetAuthority(value.authority) &&
    "provider" in value &&
    isSetupTargetProvider(value.provider) &&
    "previous" in value &&
    (value.previous === null || isSetupTargetRevision(value.previous)) &&
    "revision" in value &&
    isSetupTargetRevision(value.revision)
  ) {
    return {
      authority: value.authority,
      provider: value.provider,
      previous: value.previous,
      revision: value.revision,
    };
  }
  return undefined;
}

/** Return bounded status without publishing ledger data or provider diagnostics. */
function reply(body: object, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Identify the actual writer and OCI coordinates before attesting any saved selection. */
export function setupRuntime(
  scope: SetupRuntimeEvidence["oci"],
  writerHost: string,
) {
  const coordinates = [
    scope.tenancy,
    scope.region,
    scope.namespace,
    scope.compartment,
  ];
  return {
    binding: createHash("sha256")
      .update(JSON.stringify([writerHost, ...coordinates]))
      .digest("hex"),
    /** Match provider evidence independently of mutable names or from-browser claims. */
    matches(evidence: SetupRuntimeEvidence) {
      return (
        evidence.writerHost === writerHost &&
        evidence.oci.tenancy === scope.tenancy &&
        evidence.oci.region === scope.region &&
        evidence.oci.namespace === scope.namespace &&
        evidence.oci.compartment === scope.compartment
      );
    },
  };
}

/** Restrict this ledger capability to the independently bound owner Setup service. */
export function setupTargetApi(token: string, store: SetupTargetStore) {
  const expected = createHash("sha256").update(`Bearer ${token}`).digest();
  return {
    /** Authenticate before parsing a revision or contacting the managed database. */
    async fetch(request: Request) {
      const url = new URL(request.url);
      const readiness = url.pathname === setupRuntimeReadinessPath;
      const oci = url.pathname === setupOciVerificationPath;
      if (!oci && !readiness && url.pathname !== setupTargetPath) {
        return reply({ error: "not-found" }, 404);
      }
      const provided = request.headers.get("authorization") ?? "";
      if (
        provided.length > 135 ||
        !timingSafeEqual(
          createHash("sha256").update(provided).digest(),
          expected,
        )
      ) {
        return reply({ error: "unauthorized" }, 401);
      }
      try {
        if (oci) {
          if (
            request.method !== "POST" ||
            url.search ||
            request.headers.get("content-type") !== "application/json"
          )
            return reply({ error: "invalid-request" }, 400);
          const command = decodeSetupOciBridgeCommand(
            await boundedJson(
              request.body,
              requestBodySignal(request, 1000),
              1024,
            ).catch(() => undefined),
          );
          if (!command) return reply({ error: "invalid-request" }, 400);
          if (!store.verifyOci) return reply({ error: "unavailable" }, 503);
          return reply({ result: await store.verifyOci(command) });
        }
        if (readiness) {
          if (
            request.method !== "POST" ||
            url.search ||
            request.headers.get("content-type") !== "application/json"
          ) {
            return reply({ error: "invalid-request" }, 400);
          }
          const evidence = decodeSetupRuntimeEvidence(
            await boundedJson(
              request.body,
              requestBodySignal(request, 1000),
              1024,
            ).catch(() => undefined),
          );
          return evidence
            ? reply({ status: await store.confirm(evidence) })
            : reply({ error: "invalid-request" }, 400);
        }
        if (request.method === "GET") {
          const provider = url.searchParams.get("provider");
          if (url.searchParams.size !== 1 || !isSetupTargetProvider(provider)) {
            return reply({ error: "invalid-request" }, 400);
          }
          return reply(await store.read(provider));
        }
        if (request.method !== "PUT") {
          return reply({ error: "method-not-allowed" }, 405);
        }
        if (
          url.search ||
          request.headers.get("content-type") !== "application/json"
        ) {
          return reply({ error: "invalid-request" }, 400);
        }
        const input = activation(
          await boundedJson(
            request.body,
            requestBodySignal(request, 1000),
            256,
          ).catch(() => undefined),
        );
        if (!input) {
          return reply({ error: "invalid-request" }, 400);
        }
        return reply({ kind: await store.activate(input) });
      } catch {
        return reply({ error: "unavailable" }, 503);
      }
    },
  };
}
