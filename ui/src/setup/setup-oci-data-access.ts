import {
  type OciAccessReason,
  type OciCredential,
  type OciSetup,
  ociRecord,
  ociResource,
  ociScope,
  ociTarget,
  setupPages,
} from "../../contracts/setup-oci";

/** A stable error category from the protected OCI Setup route. */
export class OciSetupRequestError extends Error {
  constructor(readonly reason: unknown) {
    super("OCI Setup request failed");
  }
}

const reasons: readonly OciAccessReason[] = [
  "credential-rejected",
  "credential-unavailable",
  "tenancy-inaccessible",
  "home-region-mismatch",
  "namespace-mismatch",
  "target-inaccessible",
  "provider-unavailable",
];

/** Retain known failure categories without copying untrusted error details. */
function isOciAccessReason(value: unknown): value is OciAccessReason {
  return reasons.some((reason) => reason === value);
}

/** Decode the protected status response and keep only known presentation fields. */
function state(value: Record<string, unknown> | undefined): OciSetup {
  const pages = setupPages(value?.pages);
  if (!pages) {
    throw Error("Invalid Pages release metadata");
  }
  switch (value?.state) {
    case "unconnected":
      return { state: "unconnected", pages };
    case "choose": {
      const scope = ociScope(value.scope);
      const compartments = Array.isArray(value.compartments)
        ? value.compartments.map((item) => ociResource(item, "compartment"))
        : undefined;
      if (scope && compartments?.every((item) => item !== undefined)) {
        return { state: "choose", pages, scope, compartments };
      }
      break;
    }
    case "connected": {
      const target = ociTarget(value.target);
      if (target) {
        return { state: "connected", pages, target };
      }
      break;
    }
    case "reconnect":
    case "unavailable": {
      const target = value.target === null ? null : ociTarget(value.target);
      if (target !== undefined && isOciAccessReason(value.reason)) {
        return { state: value.state, pages, target, reason: value.reason };
      }
      break;
    }
    default:
      break;
  }
  throw Error("Invalid OCI Setup response");
}

/** Send signing inputs only in the same-origin, uncached Setup request body. */
async function requestOci(method: "GET" | "POST" | "PUT", input?: object) {
  const response = await fetch("/api/setup/oci", {
    method,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    ...(input === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }),
  });
  const value = ociRecord(await response.json());
  if (!response.ok) {
    throw new OciSetupRequestError(value?.error);
  }
  return state(value);
}

/** Restore the selected OCI scope or read the current compartment choices. */
export function readOciSetup() {
  return requestOci("GET");
}

/** Verify and save API signing credentials for the selected scope. */
export function connectOci(credential: OciCredential) {
  return requestOci("POST", { credential });
}

/** Save a compartment confirmed by scoped provider reads. */
export function saveOciCompartment(compartmentId: string) {
  return requestOci("PUT", { compartmentId });
}
