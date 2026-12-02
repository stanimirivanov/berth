import { isSetupTargetRevision } from "../../../contracts/setup-target";
import {
  isOciAccessReason,
  type OciCredential,
  type OciResource,
  type OciSetup,
  type OciTarget,
  ociRecord,
  ociResource,
  ociScope,
  ociTarget,
  ociTargetIdentity,
  setupPages,
} from "../../contracts/setup-oci";

/** A stable error category from the protected OCI Setup route. */
export class OciSetupRequestError extends Error {
  constructor(readonly reason: unknown) {
    super("OCI Setup request failed");
  }
}

/** Decode the protected status response and keep only known presentation fields. */
function state(value: Record<string, unknown> | undefined): OciSetup {
  const pages = setupPages(value?.pages);
  if (!pages) {
    throw new Error("Invalid Pages release metadata");
  }
  switch (value?.state) {
    case "unconnected":
      return { state: "unconnected", pages };
    case "choose": {
      const scope = ociScope(value.scope);
      const compartments = Array.isArray(value.compartments)
        ? value.compartments.map((item) => ociResource(item, "compartment"))
        : undefined;
      if (
        scope &&
        compartments?.every((item) => item !== undefined) &&
        typeof value.moreCompartments === "boolean" &&
        (value.draft === undefined || isSetupTargetRevision(value.draft))
      ) {
        return {
          state: "choose",
          pages,
          scope,
          compartments,
          moreCompartments: value.moreCompartments,
          ...(value.draft && { draft: value.draft }),
        };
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
  throw new Error("Invalid OCI Setup response");
}

/** Send signing inputs only in the same-origin, uncached Setup request body. */
async function requestOci(
  method: "GET" | "POST" | "PUT",
  input?: object,
  query = new URLSearchParams(),
) {
  const search = query.size ? `?${query}` : "";
  const response = await fetch(`/api/setup/oci${search}`, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "manual",
    ...(input === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }),
  });
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.type === "opaqueredirect"
  ) {
    throw new OciSetupRequestError("unauthorized");
  }
  const value = ociRecord(await response.json());
  if (!response.ok) {
    throw new OciSetupRequestError(value?.error);
  }
  return state(value);
}

/** Restore the selected OCI scope or read the current compartment choices. */
export function readOciSetup(name?: string, draft?: string) {
  return requestOci(
    "GET",
    undefined,
    new URLSearchParams({ ...(name && { name }), ...(draft && { draft }) }),
  );
}

/** Verify and save API signing credentials for the selected scope. */
export function connectOci(
  credential: OciCredential,
  changing: boolean,
  target: OciTarget | null,
) {
  return requestOci("POST", {
    ...(changing ? { candidateCredential: credential } : { credential }),
    ...(target && { expectedTarget: ociTargetIdentity(target) }),
  });
}

/** Save a compartment confirmed by scoped provider reads. */
export function saveOciCompartment(compartment: OciResource, draft?: string) {
  return requestOci("PUT", { compartment, ...(draft && { draft }) });
}
