import {
  decodeSetupOciWindow,
  isSetupOciIntent,
  isSetupOciTime,
} from "../../../contracts/setup-oci-verification";
import {
  isSetupTargetAuthority,
  isSetupTargetRevision,
} from "../../../contracts/setup-target";
import {
  isOciAccessReason,
  isSetupOcid,
  isSetupOciNamespace,
  isSetupOciRegion,
  type OciSetup,
  type OciSetupDraft,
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

/** Decode the opaque authorization coordinates and checked display data you can act on. */
function decodeDraft(value: unknown): OciSetupDraft | null {
  if (value === null) {
    return null;
  }
  const draft = ociRecord(value);
  const scope = draft?.scope === null ? null : ociScope(draft?.scope);
  const window =
    draft?.window === null ? null : decodeSetupOciWindow(draft?.window);
  const target =
    draft?.verifiedTarget === null ? null : ociTarget(draft?.verifiedTarget);
  const compartments = Array.isArray(draft?.compartments)
    ? draft.compartments.map((entry) => ociResource(entry, "compartment"))
    : undefined;
  if (
    !isSetupTargetRevision(draft?.candidate) ||
    !isSetupTargetRevision(draft.credentialVersion) ||
    !isSetupOciIntent(draft.intent) ||
    !(
      draft.expectedRevision === null ||
      isSetupTargetRevision(draft.expectedRevision)
    ) ||
    !(
      draft.previousCompartment === null ||
      isSetupOcid(draft.previousCompartment, "compartment")
    ) ||
    !isSetupOcid(draft.tenancy, "tenancy") ||
    !isSetupOciRegion(draft.region) ||
    !(draft.namespace === null || isSetupOciNamespace(draft.namespace)) ||
    !(draft.authority === null || isSetupTargetAuthority(draft.authority)) ||
    window === undefined ||
    scope === undefined ||
    target === undefined ||
    !compartments?.every((entry) => entry !== undefined) ||
    typeof draft.moreCompartments !== "boolean"
  ) {
    throw new Error("Invalid OCI draft");
  }
  return {
    candidate: draft.candidate,
    credentialVersion: draft.credentialVersion,
    intent: draft.intent,
    expectedRevision: draft.expectedRevision,
    previousCompartment: draft.previousCompartment,
    tenancy: draft.tenancy,
    region: draft.region,
    namespace: draft.namespace,
    authority: draft.authority,
    window,
    scope,
    compartments,
    moreCompartments: draft.moreCompartments,
    verifiedTarget: target,
  };
}

/** Decode the provider-free connection snapshot independently of candidate status. */
function state(value: Record<string, unknown> | undefined): OciSetup {
  const pages = setupPages(value?.pages);
  const target = value?.target === null ? null : ociTarget(value?.target);
  if (
    !pages ||
    target === undefined ||
    !(value?.lastVerified === null || isSetupOciTime(value?.lastVerified)) ||
    !(value.managed === "available" || value.managed === "unavailable") ||
    (value.reason !== undefined && !isOciAccessReason(value.reason))
  ) {
    throw new Error("Invalid OCI Setup response");
  }
  return {
    pages,
    target,
    lastVerified: value.lastVerified,
    managed: value.managed,
    ...(value.reason && { reason: value.reason }),
    draft: decodeDraft(value.draft),
  };
}

/** Submit signing inputs only in the same-origin, uncached Setup request body. */
export async function requestOci(input?: object) {
  const response = await fetch("/api/setup/oci", {
    method: input === undefined ? "GET" : "POST",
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
