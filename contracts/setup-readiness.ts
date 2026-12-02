import {
  isSetupTargetAuthority,
  isSetupTargetRevision,
} from "./setup-target.js";

/** Private managed endpoint for confirming the exact saved operation targets. */
export const setupRuntimeReadinessPath = "/api/setup-target/readiness";

/** Match the ledger confirmation window in migration 030. */
export const setupRuntimeConfirmationWindowMs = 15 * 60_000;

/** Check the selected Neon branch and complete OCI scope against the managed runtime. */
export interface SetupRuntimeEvidence {
  authority: string;
  neonRevision: string | null;
  ociRevision: string | null;
  writerHost: string;
  oci: {
    tenancy: string;
    region: string;
    namespace: string;
    compartment: string;
  };
}

/** A private check either confirms the configuration or exposes a fixed mismatch category. */
export type SetupRuntimeStatus =
  | "confirmed"
  | "target-mismatch"
  | "setup-changed";

/** Identify the direct, owner-configured read-write Neon endpoint. */
export function isSetupWriterHost(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 253 &&
    /^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/.test(value) &&
    !value.split(".")[0]?.endsWith("-pooler")
  );
}

/** Accept only the verified configuration coordinates without credentials. */
export function decodeSetupRuntimeEvidence(
  value: unknown,
): SetupRuntimeEvidence | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 5
  ) {
    return undefined;
  }
  if (
    !("authority" in value) ||
    !isSetupTargetAuthority(value.authority) ||
    !("neonRevision" in value) ||
    (value.neonRevision !== null &&
      !isSetupTargetRevision(value.neonRevision)) ||
    !("ociRevision" in value) ||
    (value.ociRevision !== null && !isSetupTargetRevision(value.ociRevision)) ||
    !("writerHost" in value) ||
    !isSetupWriterHost(value.writerHost) ||
    !("oci" in value) ||
    !value.oci ||
    typeof value.oci !== "object" ||
    Array.isArray(value.oci) ||
    Object.keys(value.oci).length !== 4
  ) {
    return undefined;
  }
  const { oci } = value;
  if (
    !("tenancy" in oci) ||
    typeof oci.tenancy !== "string" ||
    !/^ocid1\.tenancy\.oc1\.\.[a-z0-9]{1,128}$/.test(oci.tenancy) ||
    !("region" in oci) ||
    typeof oci.region !== "string" ||
    !/^[a-z]{2}(?:-[a-z]+)+-[1-9][0-9]?$/.test(oci.region) ||
    oci.region.length > 32 ||
    !("namespace" in oci) ||
    typeof oci.namespace !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(oci.namespace) ||
    !("compartment" in oci) ||
    typeof oci.compartment !== "string" ||
    !/^ocid1\.compartment\.oc1\.\.[a-z0-9]{8,128}$/.test(oci.compartment)
  ) {
    return undefined;
  }
  return {
    authority: value.authority,
    neonRevision: value.neonRevision,
    ociRevision: value.ociRevision,
    writerHost: value.writerHost,
    oci: {
      tenancy: oci.tenancy,
      region: oci.region,
      namespace: oci.namespace,
      compartment: oci.compartment,
    },
  };
}

/** Allow the caller to distinguish a changed target from unavailable verification. */
export function isSetupRuntimeStatus(
  value: unknown,
): value is SetupRuntimeStatus {
  return (
    value === "confirmed" ||
    value === "target-mismatch" ||
    value === "setup-changed"
  );
}
