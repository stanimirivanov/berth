import { isBucketName } from "../../contracts/bucket-review-path.ts";
import { decodeStorageSnapshot } from "../../contracts/oci-storage.ts";
import type {
  BucketScope,
  ScopedBucketReviewReader,
} from "../application/bucket-provisioning/contract.ts";
import { isTeardownRequestId } from "../application/bucket-provisioning/owner-teardown-evidence.ts";
import type { RequestActivity } from "../application/bucket-review/contract.ts";
import { managedBucketPageLimit } from "../providers/oci/client.ts";

/** Reject arrays and null before checking binding fields. */
function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Only bounded object-shaped values qualify as saved server bindings. */
function savedObject(
  raw: string | undefined,
  max: number,
): Record<string, unknown> | null {
  if (!raw || raw.length > max) return null;
  try {
    return record(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Keep the evidence time tied to the authenticated provider capture. */
function stamp(value: unknown) {
  if (typeof value !== "string") return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value
    ? time
    : NaN;
}

/** Require a terminal, authenticated response from one dated request. */
function receipt(value: Record<string, unknown> | null, source: string) {
  if (
    !value ||
    value.source !== source ||
    value.status !== 200 ||
    value.coverage !== "complete" ||
    value.nextPage !== null ||
    !isTeardownRequestId(value.requestId)
  )
    return null;
  const observed = stamp(value.observedAt);
  return Number.isFinite(observed)
    ? {
        source,
        requestId: value.requestId,
        observedAt: new Date(observed).toISOString(),
      }
    : null;
}

/** Qualify absence only from complete listings for every compartment in the dated home-region namespace. */
function listedNames(
  scope: BucketScope,
  value: Record<string, unknown> | null,
) {
  const target = record(value?.scope);
  const discovery = record(value?.discovery);
  const namespaceReceipt = receipt(discovery, "oci-list-compartments");
  const compartments = discovery?.compartments;
  const pages = value?.pages;
  if (
    !target ||
    target.tenancy !== scope.tenancy ||
    target.region !== scope.region ||
    target.compartment !== scope.compartment ||
    target.namespace !== scope.namespace ||
    !namespaceReceipt ||
    discovery?.tenancy !== scope.tenancy ||
    discovery.region !== scope.region ||
    !Array.isArray(compartments) ||
    compartments.length > 1000 ||
    !compartments.every(
      (id) =>
        typeof id === "string" &&
        (id === scope.tenancy ||
          /^ocid1\.compartment\.oc1\.\.[a-z0-9]{8,128}$/.test(id)),
    ) ||
    new Set(compartments).size !== compartments.length ||
    !compartments.includes(scope.tenancy) ||
    !compartments.includes(scope.compartment) ||
    !Array.isArray(pages) ||
    pages.length !== compartments.length
  )
    return null;
  const unobserved = new Set<string>(compartments);
  const names = new Set<string>();
  const seenRequests = new Set([namespaceReceipt.requestId]);
  const evidence = [{ ...namespaceReceipt, compartment: scope.tenancy }];
  for (const raw of pages) {
    const page = record(raw);
    const read = receipt(page, "oci-list-buckets");
    if (
      !read ||
      !page ||
      typeof page.compartment !== "string" ||
      page.tenancy !== scope.tenancy ||
      page.region !== scope.region ||
      page.namespace !== scope.namespace ||
      !unobserved.delete(page.compartment) ||
      seenRequests.has(read.requestId) ||
      !Array.isArray(page.names) ||
      page.names.length > managedBucketPageLimit ||
      !page.names.every(isBucketName)
    )
      return null;
    seenRequests.add(read.requestId);
    evidence.push({ ...read, compartment: page.compartment });
    for (const name of page.names) {
      if (names.has(name)) return null;
      names.add(name);
    }
  }
  const times = evidence.map(({ observedAt }) => Date.parse(observedAt));
  return {
    names,
    observedAt: new Date(Math.min(...times)).toISOString(),
    latest: Math.max(...times),
    provenance: {
      discovery: {
        ...namespaceReceipt,
        tenancy: scope.tenancy,
        region: scope.region,
      },
      listings: evidence.slice(1),
    },
  };
}

/** Require a complete tenancy-wide activity watermark, including active reserves and unresolved prior dispatches. */
function externalActivity(
  scope: BucketScope,
  value: Record<string, unknown> | null,
): RequestActivity | null {
  const {
    source,
    tenancy,
    coverage,
    observedAt,
    periodStart,
    dispatches,
    activeReserves,
  } = value ?? {};
  if (
    source !== "retained-tenant-ledgers" ||
    tenancy !== scope.tenancy ||
    coverage !== "complete" ||
    typeof observedAt !== "string" ||
    typeof periodStart !== "string" ||
    !Array.isArray(dispatches) ||
    !Array.isArray(activeReserves)
  )
    return null;
  const activity: RequestActivity = {
    observedAt,
    periodStart,
    dispatches,
    activeReserves,
  };
  if (
    !activity.dispatches.every(
      (entry) =>
        entry &&
        typeof entry.id === "string" &&
        typeof entry.dispatchedAt === "string" &&
        (entry.chargedAt === null || typeof entry.chargedAt === "string") &&
        (entry.reserve === undefined || typeof entry.reserve === "string"),
    ) ||
    !activity.activeReserves.every(
      (entry) =>
        entry &&
        typeof entry.id === "string" &&
        typeof entry.requests === "number",
    )
  )
    return null;
  return {
    observedAt,
    periodStart,
    dispatches: activity.dispatches.map(
      ({ id, chargedAt, dispatchedAt, reserve }) => ({
        id,
        chargedAt,
        dispatchedAt,
        ...(reserve === undefined ? {} : { reserve }),
      }),
    ),
    activeReserves: activity.activeReserves.map(({ id, requests }) => ({
      id,
      requests,
    })),
  };
}

/** Read retained allowance evidence without issuing provider discovery or refreshing it on request. */
export function managedBucketEvidence(
  scope: BucketScope,
  env: Record<string, string | undefined>,
  readAllowance: () => Promise<unknown>,
): ScopedBucketReviewReader {
  const listing = listedNames(
    scope,
    savedObject(env.BERTH_MANAGED_NAME_EVIDENCE, 300_000),
  );
  const requests = externalActivity(
    scope,
    savedObject(env.BERTH_MANAGED_REQUEST_ACTIVITY, 300_000),
  );
  const saved = savedObject(env.BERTH_OCI_FREE_PLAN_EVIDENCE, 1024);
  const account = saved && {
    tenancy: saved.tenancy,
    region: saved.region,
    plan: saved.plan,
    observedAt: saved.observedAt,
  };
  return {
    /** Combine the retained allowance view and dated evidence for this exact name. */
    async read(name, now) {
      let allowances = null;
      try {
        allowances = decodeStorageSnapshot(await readAllowance());
      } catch {
        // A missing allowance snapshot has no qualifying meters.
      }
      return {
        target: { tenancy: scope.tenancy, region: scope.region },
        nameTarget: { ...scope, name },
        account,
        allowances,
        requests,
        bucket:
          listing && listing.latest <= now
            ? {
                kind: listing.names.has(name) ? "collision" : "available",
                observedAt: listing.observedAt,
                provenance: listing.provenance,
              }
            : null,
      };
    },
  };
}
