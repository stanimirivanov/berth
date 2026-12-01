import { decodeStorageSnapshot } from "../../contracts/oci-storage.ts";
import type { NameRefreshLedger } from "../application/bucket-name-refresh/contract.ts";
import type {
  BucketScope,
  ScopedBucketReviewReader,
} from "../application/bucket-provisioning/contract.ts";
import type { RequestActivity } from "../application/bucket-review/contract.ts";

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
        typeof entry.requests === "number" &&
        (entry.kind === undefined ||
          entry.kind === "cleanup" ||
          entry.kind === "other"),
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
    activeReserves: activity.activeReserves.map(({ id, requests, kind }) => ({
      id,
      requests,
      ...(kind === undefined ? {} : { kind }),
    })),
  };
}

/** Read retained allowance evidence without issuing provider discovery or refreshing it on request. */
export function managedBucketEvidence(
  scope: BucketScope,
  env: Record<string, string | undefined>,
  readAllowance: () => Promise<unknown>,
  observeName: NameRefreshLedger["observe"],
) {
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

  /** Read the independent account and allowance data without accessing name observations. */
  async function readRefresh() {
    let allowances = null;
    try {
      allowances = decodeStorageSnapshot(await readAllowance());
    } catch {
      // A missing allowance snapshot has no qualifying meters.
    }
    return {
      target: {
        tenancy: scope.tenancy,
        region: scope.region,
        namespace: scope.namespace,
      },
      account,
      allowances,
      requests,
    };
  }

  const bucketReview: ScopedBucketReviewReader = {
    /** Bind each retained name decision to the exact managed review target. */
    async read(name) {
      const current = await readRefresh();
      return {
        ...current,
        nameTarget: { ...scope, name },
        bucket: await observeName(name),
      };
    },
    /** Verification checks allowances and usage for a known instance. */
    async readVerification() {
      return { ...(await readRefresh()), bucket: null };
    },
  };
  return { bucketReview, readRefresh };
}
