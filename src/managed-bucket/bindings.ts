import type { BucketScope } from "../application/bucket-provisioning/contract.ts";
import { isStorageTarget } from "../application/oci-storage/contract.ts";

/** Read the exact configured OCI tenancy, home region, namespace and managed compartment. */
export function managedBucketScope(
  env: Record<string, string | undefined>,
): BucketScope {
  const scope = {
    tenancy: env.BERTH_OCI_TENANCY ?? "",
    region: env.BERTH_OCI_REGION ?? "",
    namespace: env.BERTH_OCI_NAMESPACE ?? "",
    compartment: env.BERTH_OCI_COMPARTMENT ?? "",
  };
  if (
    !isStorageTarget(scope) ||
    !/^[a-z]{2}-[a-z]+-[1-9]$/.test(scope.region) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(scope.namespace) ||
    !/^ocid1\.compartment\.oc1\.\.[a-z0-9]{8,128}$/.test(scope.compartment)
  )
    throw Error("Invalid managed bucket scope");
  return scope;
}
