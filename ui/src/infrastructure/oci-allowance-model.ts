import {
  type MonthlyGap,
  type MonthlyMeter,
  type MonthlyOutcome,
  type MonthlyReading,
  monthlyAllowance,
} from "../../contracts/oci-storage";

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
  status: "Stale" | "Current" | "Unknown";
  reason:
    | MonthlyGap
    | "no-reading"
    | "saved-read-unavailable"
    | "previous-period"
    | "awaiting-observation"
    | "expired"
    | null;
  applicableAllowance: number | null;
  remaining: number | null;
  warning: WarningThreshold | null;
}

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

/** A dated reading qualifies only after its observation and cutoff in the UTC billing month. */
export function monthlyEligibilityAt(reading: MonthlyReading): number {
  return Math.max(
    Date.parse(reading.periodStart),
    Date.parse(reading.observedAt),
    Date.parse(reading.accountingCutoff ?? reading.observedAt),
  );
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
  },
): MonthlyMeterView {
  const reading = outcome?.reading ?? null;
  const cutoff = reading?.accountingCutoff ?? null;
  const expired =
    reading !== null &&
    context.observedThrough >= Date.parse(reading.expiresAt);
  const rolledOver =
    reading !== null &&
    context.observedThrough >= Date.parse(reading.periodEnd);
  const awaitingObservation =
    reading !== null && context.now < monthlyEligibilityAt(reading);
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
    applicable && reading.coverage === "complete" && cutoff !== null;
  const limit = monthlyAllowance[meter];
  let reason: MonthlyMeterView["reason"] =
    gap === undefined ? "no-reading" : context.collection ? null : gap;
  if (context.unavailable) {
    reason = "saved-read-unavailable";
  } else if (rolledOver) {
    reason = "previous-period";
  } else if (expired) {
    reason = "expired";
  } else if (awaitingObservation && gap === null) {
    reason = "awaiting-observation";
  }
  return {
    reading,
    status: stale ? "Stale" : current ? "Current" : "Unknown",
    reason,
    applicableAllowance: meter === "outbound" && applicable ? limit : null,
    remaining: current ? Math.max(0, limit - reading.used) : null,
    warning: current ? warningThreshold(reading.used, limit) : null,
  };
}
