import type {
  SetupOciIntent,
  SetupOciWindow,
} from "../../contracts/setup-oci-verification.js";
/** OCI signing inputs submitted in the protected request body only. */
export interface OciCredential {
  tenancyId: string;
  userId: string;
  fingerprint: string;
  region: string;
  privateKey: string;
}

/** A provider-verified OCI resource identity and display name. */
export interface OciResource {
  id: string;
  name: string;
}

/** The independently verified tenancy and Object Storage scope. */
export interface OciScope {
  tenancy: OciResource;
  region: string;
  namespace: string;
}

/** The exact OCI scope selected by the owner. */
export interface OciTarget extends OciScope {
  compartment: OciResource;
}

/** Identify the selected scope independently of its display names. */
export function ociTargetIdentity(target: OciTarget) {
  return {
    tenancyId: target.tenancy.id,
    region: target.region,
    namespace: target.namespace,
    compartmentId: target.compartment.id,
  };
}

/** Pages identity from the verified owner release configuration. */
export interface SetupPages {
  accountId: string;
  origin: string;
}

const accessReasons = [
  "credential-rejected",
  "credential-unavailable",
  "custody-unavailable",
  "tenancy-inaccessible",
  "home-region-mismatch",
  "namespace-mismatch",
  "target-inaccessible",
  "provider-unavailable",
] as const;

/** Redacted reasons Setup can surface without returning provider diagnostics. */
export type OciAccessReason = (typeof accessReasons)[number];

/** Admit only the access reasons declared in the public OCI Setup contract. */
export function isOciAccessReason(value: unknown): value is OciAccessReason {
  return accessReasons.some((reason) => reason === value);
}

/** Provider-free projection of the selected target and the independently staged draft. */
export interface OciSetup {
  pages: SetupPages;
  target: OciTarget | null;
  lastVerified: string | null;
  managed: "available" | "unavailable";
  reason?: OciAccessReason;
  draft: OciSetupDraft | null;
}

/** Private authorization coordinates exclude the encrypted key and signing details. */
export interface OciSetupDraft {
  candidate: string;
  credentialVersion: string;
  intent: SetupOciIntent;
  expectedRevision: string | null;
  previousCompartment: string | null;
  tenancy: string;
  region: string;
  namespace: string | null;
  authority: string | null;
  window: SetupOciWindow | null;
  scope: OciScope | null;
  compartments: OciResource[];
  moreCompartments: boolean;
  verifiedTarget: OciTarget | null;
}

/** Narrow an untrusted JSON object before projecting its known fields. */
export function ociRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Restrict identities to the commercial realm and a single OCI path segment. */
export function isSetupOcid(
  value: unknown,
  type: "tenancy" | "user" | "compartment",
): value is string {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    new RegExp(`^ocid1\\.${type}\\.oc1\\.[a-z0-9-]*\\.[a-z0-9]+$`).test(value)
  );
}

/** Allow only commercial-style DNS labels as regional API authorities. */
export function isSetupOciRegion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 32 &&
    /^[a-z]{2}(?:-[a-z]+)+-[1-9][0-9]?$/.test(value)
  );
}

/** Accept an Object Storage namespace that is safe as one path segment. */
export function isSetupOciNamespace(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(value);
}

/** Restrict exact-name searches to OCI's compartment name format. */
export function isSetupOciCompartmentName(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._-]{1,100}$/.test(value);
}

/** Project a verified name and identity from an untrusted OCI response. */
export function ociResource(value: unknown, type: "tenancy" | "compartment") {
  const resource = ociRecord(value);
  if (
    isSetupOcid(resource?.id, type) &&
    typeof resource.name === "string" &&
    resource.name.trim() &&
    resource.name.length <= 256
  ) {
    return { id: resource.id, name: resource.name };
  }
  return undefined;
}

/** Decode the scope without retaining extra provider fields. */
export function ociScope(value: unknown): OciScope | undefined {
  const scope = ociRecord(value);
  const tenancy = ociResource(scope?.tenancy, "tenancy");
  if (
    tenancy &&
    isSetupOciRegion(scope?.region) &&
    isSetupOciNamespace(scope.namespace)
  ) {
    return { tenancy, region: scope.region, namespace: scope.namespace };
  }
  return undefined;
}

/** Decode the selected compartment together with its verified OCI scope. */
export function ociTarget(value: unknown): OciTarget | undefined {
  const target = ociRecord(value);
  const scope = ociScope(target);
  const compartment = ociResource(target?.compartment, "compartment");
  return scope && compartment ? { ...scope, compartment } : undefined;
}

/** Decode configuration published for a verified HTTPS production origin. */
export function setupPages(value: unknown): SetupPages | undefined {
  const pages = ociRecord(value);
  if (
    typeof pages?.accountId !== "string" ||
    !/^[0-9a-f]{32}$/.test(pages.accountId) ||
    typeof pages.origin !== "string"
  ) {
    return undefined;
  }
  const parsed = URL.parse(pages.origin);
  if (parsed?.protocol === "https:" && parsed.origin === pages.origin) {
    return { accountId: pages.accountId, origin: pages.origin };
  }
  return undefined;
}
