import { isBucketName } from "../../../contracts/bucket-review-path.ts";
import { isTeardownRevision } from "../../../contracts/bucket-teardown.ts";
import {
  isOperationId,
  validTimestamp,
} from "../../../contracts/history-fields.ts";
import { isInventoryCursor } from "../../../contracts/inventory.ts";
import { isBucketId } from "../../../contracts/oci-bucket-identity.ts";
import {
  type BucketScope,
  sameBucketScope,
  type VerifiedBucketRemoval,
} from "./contract.ts";

/** Evidence imported from the independent OCI procedure for a saved teardown and exact revision. */
export interface OwnerTeardownEvidence extends VerifiedBucketRemoval {
  teardown: string;
  deletion: {
    kind: "conditional-delete";
    revision: string;
    status: 204;
    requestId: string;
    acknowledgedAt: string;
  };
  absence: {
    kind: "complete-authenticated-listing";
    scope: BucketScope;
    status: 200;
    requestId: string;
  };
}

/** Private response provenance captured before the OCI SDK drops transport headers. */
export interface TeardownProviderReceipt {
  status: 200 | 204;
  requestId: string;
  observedAt: string;
}

/** Private OCI request references exclude whitespace, URLs and arbitrary response bodies. */
export function isTeardownRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9_-]+(?:[/][A-Za-z0-9_-]+)*$/.test(value) &&
    value.length <= 256
  );
}

/** Decode the private receipt fields recorded by the explicitly trusted owner intake. */
export function decodeOwnerTeardownEvidence(
  input: unknown,
  scope: BucketScope,
): OwnerTeardownEvidence | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const evidence = input as Partial<OwnerTeardownEvidence>;
  const {
    presence,
    teardown,
    target,
    providerId,
    observedAt,
    deletion,
    absence,
  } = evidence;
  if (
    presence !== "verified-absent" ||
    !isOperationId(teardown) ||
    !target ||
    !isInventoryCursor(target.instance) ||
    !isBucketName(target.name) ||
    target.name === "." ||
    target.name === ".." ||
    target.tenancy !== scope.tenancy ||
    target.namespace !== scope.namespace ||
    target.region !== scope.region ||
    target.compartment !== scope.compartment ||
    !isBucketId(providerId) ||
    !validTimestamp(observedAt) ||
    deletion?.kind !== "conditional-delete" ||
    deletion.status !== 204 ||
    !isTeardownRevision(deletion.revision) ||
    !isTeardownRequestId(deletion.requestId) ||
    !validTimestamp(deletion.acknowledgedAt) ||
    absence?.kind !== "complete-authenticated-listing" ||
    absence.status !== 200 ||
    !absence.scope ||
    !sameBucketScope(absence.scope, scope) ||
    !isTeardownRequestId(absence.requestId) ||
    absence.requestId === deletion.requestId ||
    Date.parse(deletion.acknowledgedAt) > Date.parse(observedAt)
  )
    return null;

  return {
    presence,
    teardown,
    target: { ...scope, instance: target.instance, name: target.name },
    providerId,
    observedAt,
    deletion: {
      kind: deletion.kind,
      revision: deletion.revision,
      status: deletion.status,
      requestId: deletion.requestId,
      acknowledgedAt: deletion.acknowledgedAt,
    },
    absence: {
      kind: absence.kind,
      scope: { ...scope },
      status: absence.status,
      requestId: absence.requestId,
    },
  };
}
