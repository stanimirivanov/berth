import type {
  MonthlyGap,
  MonthlyReading,
  OwnerReading,
  requestUsageSku,
  StorageGap,
  StorageReading,
  StorageSnapshot,
  UsageSku,
} from "../../../contracts/oci-storage.ts";
import {
  accountEligibilityAge,
  isAllowanceTenancy,
} from "../../../contracts/oci-storage.ts";

export type {
  MonthlyReading,
  StorageSnapshot,
  UsageSku,
} from "../../../contracts/oci-storage.ts";
export {
  isOutboundUsageSku,
  outboundZones,
  requestUsageSku,
  storageAllowance,
  usagePeriod,
} from "../../../contracts/oci-storage.ts";

/** A meter with no usable observation can report a shared collection or coverage failure. */
type MonthlyUnavailableGap = Exclude<
  MonthlyGap,
  "accounting-cutoff-unverified" | "outbound-scope-unverified"
>;

/** Quantities use the saved units of the fixed SKU for this submission. */
type SubmittedReading<Sku extends UsageSku> = Omit<
  MonthlyReading,
  "sku" | "coverage" | "accountingCutoff"
> & { sku: Sku };

/** New observations carry the coverage and cutoff allowed for their own outcome. */
export type MonthlyOutcomeSubmission<Sku extends UsageSku> =
  | {
      gap: null;
      reading: SubmittedReading<Sku> & {
        coverage: "complete";
        accountingCutoff: string;
      };
    }
  | {
      gap: "accounting-cutoff-unverified";
      reading: SubmittedReading<Sku> & {
        coverage: "partial";
        accountingCutoff: null;
      };
    }
  | { gap: MonthlyUnavailableGap; reading: null };

/** Compilation guards new evidence by meter. PostgreSQL independently validates settlement. */
export interface MonthlySubmission {
  requests: MonthlyOutcomeSubmission<typeof requestUsageSku>;
  outbound:
    | MonthlyOutcomeSubmission<Exclude<UsageSku, typeof requestUsageSku>>
    | { gap: "outbound-scope-unverified"; reading: null };
}

/** One refresh returns qualified or provisional evidence, or an explicit gap. */
export type StorageEvidence = (
  | { gap: null | "accounting-cutoff-unverified"; reading: StorageReading }
  | { gap: Exclude<StorageGap, "accounting-cutoff-unverified">; reading: null }
) & { monthly?: MonthlySubmission };

/** The storage adapter owns slot admission and monotonic result settlement. */
export interface StorageRepository {
  read(): Promise<StorageSnapshot>;
  claim(attemptedAt: string): Promise<boolean>;
  finish(attemptedAt: string, evidence: StorageEvidence): Promise<void>;
}

/** A separate owner action can save evidence without collection or provider privileges. */
export interface OwnerEvidenceAction {
  token: string;
  tenancy: string;
  accountUntil(now: number): number;
  save(reading: OwnerReading, accountUntil: number): Promise<boolean>;
}

/** The scheduled collector obtains one bounded evidence outcome for the configured tenancy. */
export type StorageCollector = () => Promise<StorageEvidence>;

/** Record an unavailable shared query without manufacturing observations or qualified zeroes. */
export function missingMonthlyEvidence(
  gap: MonthlyUnavailableGap,
): MonthlySubmission {
  return { requests: { gap, reading: null }, outbound: { gap, reading: null } };
}

/** The OCI connection is bound to the same tenancy and home region as the plan evidence. */
export interface StorageTarget {
  tenancy: string;
  region: string;
}

/** Allow only the configured OCI tenancy and a canonical OCI home region. */
export function isStorageTarget(target: StorageTarget): boolean {
  return (
    isAllowanceTenancy(target.tenancy) &&
    /^[a-z]{2}-[a-z]+-[1-9][0-9]?$/.test(target.region)
  );
}

/** The limits value cannot establish account type. Require fresh Console evidence tied to the target. */
export function eligibilityExpiry(
  value: unknown,
  target: StorageTarget,
  now: number,
): number {
  if (
    !isStorageTarget(target) ||
    value === null ||
    typeof value !== "object" ||
    !("tenancy" in value) ||
    value.tenancy !== target.tenancy ||
    !("region" in value) ||
    value.region !== target.region ||
    !("plan" in value) ||
    value.plan !== "always-free-only" ||
    !("observedAt" in value) ||
    typeof value.observedAt !== "string"
  )
    return 0;
  const observed = Date.parse(value.observedAt);
  return Number.isFinite(observed) &&
    new Date(observed).toISOString() === value.observedAt &&
    observed <= now
    ? observed + accountEligibilityAge
    : 0;
}
