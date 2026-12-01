import { decodeStorageSnapshot } from "../../contracts/oci-storage.ts";
import type { NameRefreshLedger } from "../application/bucket-name-refresh/contract.ts";
import type {
  BucketScope,
  ScopedBucketReviewReader,
} from "../application/bucket-provisioning/contract.ts";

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

/** Read retained allowance evidence without issuing provider discovery or refreshing it on request. */
export function managedBucketEvidence(
  scope: BucketScope,
  env: Record<string, string | undefined>,
  readAllowance: () => Promise<unknown>,
  observeName: NameRefreshLedger["observe"],
) {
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
      requests: null,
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
