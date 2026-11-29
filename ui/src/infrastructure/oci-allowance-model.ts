import {
  type MonthlyGap,
  type MonthlyMeter,
  type MonthlyOutcome,
  type MonthlyReading,
  monthlyAllowance,
  type OwnerEvidenceError,
  qualifiedAutomaticAllowance,
  type SavedOwnerReading,
} from "../../contracts/oci-storage";

/** Evidence and action state for the portion of an allowance meter filled by the owner. */
export interface OwnerEvidenceView {
  reading: SavedOwnerReading | null;
  current: boolean;
  staleReason:
    | "account-unverified"
    | "unavailable"
    | "previous-period"
    | "expired"
    | "awaiting-observation"
    | null;
  target: string | null;
  period: { periodStart: string; periodEnd: string };
  saveInProgress: boolean;
  saving: boolean;
  error: OwnerEvidenceError | "unavailable" | null;
}

/** A pending claim's status and its effect on observations from prior collections. */
export interface CollectionView {
  status: "pending" | "overdue" | "unknown";
  previousObservationStale: boolean;
}

/** Allowance warning thresholds expressed as percentages of the fixed limit. */
export type WarningThreshold = 80 | 95 | 100;

/** A dated monthly observation with independently qualified headroom, in the meter's saved units. */
export interface MonthlyMeterView {
  reading: MonthlyReading | null;
  previousObservation: boolean;
  status: "Stale" | "Current" | "Unknown";
  reason:
    | MonthlyGap
    | "no-reading"
    | "previous-period"
    | "awaiting-observation"
    | "expired"
    | null;
  lastSettledGap: { attemptedAt: string; gap: MonthlyGap } | null;
  applicableAllowance: number | null;
  remaining: number | null;
  warning: WarningThreshold | null;
}

/** Owner-visible explanations for each qualified warning threshold. */
export const warningMessage = {
  80: "Approaching limit (80% threshold reached)",
  95: "Near limit (95% threshold reached)",
  100: "Limit reached (100% threshold reached)",
};

/** Use the same thresholds for each qualified OCI allowance reading. */
export function warningThreshold(
  used: number,
  limit: number,
): WarningThreshold | null {
  const fraction = used / limit;
  if (fraction >= 1) {
    return 100;
  }
  if (fraction >= 0.95) {
    return 95;
  }
  return fraction >= 0.8 ? 80 : null;
}

/** Use the same eligibility, expiry and billing boundaries for scheduling and presentation. */
export function monthlyDeadlines(reading: MonthlyReading) {
  return {
    eligibleAt: Math.max(
      Date.parse(reading.periodStart),
      Date.parse(reading.observedAt),
      Date.parse(reading.accountingCutoff ?? reading.observedAt),
    ),
    expiresAt: Date.parse(reading.expiresAt),
    periodEnd: Date.parse(reading.periodEnd),
  };
}

/** Keep the dated observation visible when gaps or expiry make its headroom unknown. */
export function monthlyMeterView(
  meter: MonthlyMeter,
  outcome: MonthlyOutcome | undefined,
  context: {
    now: number;
    observedThrough: number;
    unavailable: boolean;
    collection: CollectionView | null;
    lastSettledAttemptAt: string | null;
  },
): MonthlyMeterView {
  const reading = outcome?.reading ?? null;
  const cutoff = reading?.accountingCutoff ?? null;
  const deadlines = reading ? monthlyDeadlines(reading) : null;
  const expired =
    deadlines !== null && context.observedThrough >= deadlines.expiresAt;
  const rolledOver =
    deadlines !== null && context.observedThrough >= deadlines.periodEnd;
  const awaitingObservation =
    deadlines !== null && context.now < deadlines.eligibleAt;
  const gap = outcome?.gap;
  const stale =
    reading !== null &&
    (context.unavailable ||
      expired ||
      rolledOver ||
      context.collection?.previousObservationStale === true ||
      (gap != null &&
        (gap !== "accounting-cutoff-unverified" || cutoff !== null)));
  const applicable = reading !== null && !awaitingObservation && !stale;
  const current =
    applicable &&
    qualifiedAutomaticAllowance(
      reading,
      gap,
      context.now,
      context.observedThrough,
    ) !== null;
  const limit = monthlyAllowance[meter];
  let reason: MonthlyMeterView["reason"] =
    gap === undefined && !context.unavailable ? "no-reading" : null;
  if (rolledOver) {
    reason = "previous-period";
  } else if (expired) {
    reason = "expired";
  } else if (awaitingObservation && gap === null) {
    reason = "awaiting-observation";
  } else if (!context.collection && gap !== undefined) {
    reason = gap;
  }
  const lastSettledAt = context.collection
    ? context.lastSettledAttemptAt
    : null;
  return {
    reading,
    previousObservation: reading !== null && context.collection !== null,
    status: stale ? "Stale" : current ? "Current" : "Unknown",
    reason,
    lastSettledGap:
      lastSettledAt !== null && gap != null
        ? { attemptedAt: lastSettledAt, gap }
        : null,
    applicableAllowance: meter === "outbound" && applicable ? limit : null,
    remaining: current ? Math.max(0, limit - reading.used) : null,
    warning: current ? warningThreshold(reading.used, limit) : null,
  };
}
