/** Decimal-byte ceiling used for an eligible Always Free-only tenancy. */
export const storageAllowance = 20_000_000_000;

/** Maximum age in milliseconds of Always Free-only account verification. */
export const accountEligibilityAge = 86_400_000;

/** Fixed owner-visible explanations. Internal OCI data stays inside the collector. */
export type StorageGap =
  | "account-unverified"
  | "region-coverage-unverified"
  | "storage-coverage-unverified"
  | "response-time-unverified"
  | "accounting-cutoff-unverified"
  | "oci-unavailable";

/** A dated Limits observation. respondedAt is the HTTP date, not an accounting cutoff. */
export interface StorageReading {
  usedBytes: number;
  limitBytes: typeof storageAllowance;
  observedAt: string;
  respondedAt: string;
  accountingCutoff: string | null;
  expiresAt: string;
  source: "OCI";
}

/** Reviewed outbound origin-zone SKUs and their visible provider scopes. */
export const outboundZones = {
  B88327: "North America, Europe and UK",
  B93455: "APAC, Japan and South America",
  B93456: "Middle East and Africa",
} as const;

/** The billed SKU for Object Storage API request usage. */
export const requestUsageSku = "B91627";

/** Admit only the reviewed outbound origin-zone SKUs. */
export function isOutboundUsageSku(
  value: unknown,
): value is keyof typeof outboundZones {
  return typeof value === "string" && Object.hasOwn(outboundZones, value);
}

/** The monthly billing meters tracked independently of point-in-time storage. */
export type MonthlyMeter = "requests" | "outbound";

/** Identifies the billed request meter or one outbound origin zone. */
export type UsageSku = typeof requestUsageSku | keyof typeof outboundZones;

/** A fixed reason why a dated monthly reading cannot establish remaining allowance. */
export type MonthlyGap =
  | "account-unverified"
  | "oci-unavailable"
  | "response-time-unverified"
  | "usage-coverage-unverified"
  | "outbound-scope-unverified"
  | "accounting-cutoff-unverified";

/** Fixed monthly ceilings in requests and thousandths of a provider GB, respectively. */
export const monthlyAllowance: Record<MonthlyMeter, number> = {
  requests: 50_000,
  outbound: 10_000_000,
};

/** Usage is an integer count of requests or thousandths of one provider GB, according to SKU. */
export interface MonthlyReading {
  sku: UsageSku;
  used: number;
  source: "OCI Usage API";
  periodStart: string;
  periodEnd: string;
  observedAt: string;
  respondedAt: string;
  reportedThrough: string;
  coverage: "partial" | "complete";
  accountingCutoff: string | null;
  expiresAt: string;
}

/** The last attempt and last usable observation may describe different collections. */
export interface MonthlyOutcome {
  gap: MonthlyGap | null;
  reading: MonthlyReading | null;
}

/** Each meter retains its own gap even though both use the same collection slot. */
export type MonthlyEvidence = Record<MonthlyMeter, MonthlyOutcome>;

/** Get the bounds of the UTC billing month containing the given instant. */
export function usagePeriod(at: number) {
  const boundary = new Date(at);
  boundary.setUTCDate(1);
  boundary.setUTCHours(0, 0, 0, 0);
  const periodStart = boundary.toISOString();
  boundary.setUTCMonth(boundary.getUTCMonth() + 1);
  return { periodStart, periodEnd: boundary.toISOString() };
}

/** Schedule provenance for the latest claim and the previous settled outcome. */
export interface StorageProvenance {
  lastSettledAttemptAt: string | null;
  pending: {
    startedAt: string | null;
    overdueAt: string | null;
    previousObservationStale?: true;
  } | null;
}

/** The two required meters that a complete owner observation can qualify. */
export type OwnerMeter = "storage" | "requests";

/** A fixed OCI provenance label. Raw evidence stays with the owner. */
export type OwnerEvidenceSource = "oci-console" | "oci-usage-report";

/** Dated, explicitly qualified evidence for the configured tenancy's complete meter. */
type OwnerObservation = {
  coverage: "complete";
  amount: string;
  zeroVerified: boolean;
  evidenceSource: OwnerEvidenceSource;
  observedAt: string;
  accountingCutoff: string;
} & (
  | { meter: "storage"; unit: "bytes" }
  | {
      meter: "requests";
      unit: "requests";
      periodStart: string;
      periodEnd: string;
    }
);

/** Evidence submission identifies the exact configured tenancy. */
export type OwnerSubmission = OwnerObservation & { tenancy: string };

/** The saved public projection preserves original dates and a safe provenance label. */
export type SavedOwnerReading = OwnerObservation & {
  source: "owner";
  expiresAt: string;
};

/** Settlement also carries the tenancy, which the database checks and keeps private. */
export type OwnerReading = SavedOwnerReading & { tenancy: string };

/** A fixed, owner-actionable rejection code safe to return through Pages. */
export type OwnerEvidenceError =
  | "invalid-evidence"
  | "scope-unverified"
  | "quantity-unverified"
  | "source-unverified"
  | "period-unverified"
  | "time-unverified"
  | "account-unverified"
  | "evidence-conflict";

/** Only an exact, bounded tenancy identifier can be used for evidence scope. */
export function isAllowanceTenancy(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^ocid1\.tenancy\.oc1\.\.[A-Za-z0-9]{1,128}$/.test(value)
  );
}

/** The latest slot, latest settled gap and last retained reading can describe different attempts. */
export interface StorageSnapshot {
  attemptedAt: string | null;
  gap: StorageGap | null;
  reading: StorageReading | null;
  provenance?: StorageProvenance;
  monthly?: MonthlyEvidence;
  ownerEvidence?: Partial<Record<OwnerMeter, SavedOwnerReading>>;
  ownerEvidenceTarget?: string;
  ownerEvidenceServerTime?: string;
}

/** Require an ordinary JSON object before reading interpreted fields. */
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Error("Invalid storage observation");
  }
  return value as Record<string, unknown>;
}

/** Only canonical UTC dates round-trip between PostgreSQL, Pages and the browser. */
function timestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

/** Derive the existing freshness ceilings using the original evidence times. */
function ownerDeadline(observation: OwnerObservation) {
  return observation.meter === "storage"
    ? Date.parse(observation.accountingCutoff) + 7_200_000
    : Math.min(
        Date.parse(observation.observedAt) + 86_400_000,
        Date.parse(observation.periodEnd),
      );
}

/** Validate the entire observation. Decimal text avoids JSON number rounding at admission. */
function ownerObservation(
  value: unknown,
): { reading: OwnerObservation } | { error: OwnerEvidenceError } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { error: "invalid-evidence" };
  }
  const {
    meter,
    coverage,
    unit,
    amount,
    zeroVerified,
    evidenceSource,
    observedAt,
    accountingCutoff,
    periodStart,
    periodEnd,
    ...extra
  } = record(value);
  if (
    (meter !== "storage" && meter !== "requests") ||
    Object.keys(extra).length
  ) {
    return { error: "invalid-evidence" };
  }
  if (coverage !== "complete") {
    return { error: "scope-unverified" };
  }
  if (
    unit !== (meter === "storage" ? "bytes" : "requests") ||
    typeof amount !== "string" ||
    !/^(0|[1-9][0-9]{0,15})$/.test(amount) ||
    !Number.isSafeInteger(Number(amount)) ||
    zeroVerified !== (amount === "0")
  ) {
    return { error: "quantity-unverified" };
  }
  if (
    evidenceSource !== "oci-console" &&
    evidenceSource !== "oci-usage-report"
  ) {
    return { error: "source-unverified" };
  }
  if (
    !timestamp(observedAt) ||
    !timestamp(accountingCutoff) ||
    accountingCutoff > observedAt
  ) {
    return { error: "time-unverified" };
  }
  const common = {
    coverage,
    amount,
    zeroVerified,
    evidenceSource,
    observedAt,
    accountingCutoff,
  } as const;
  if (meter === "storage") {
    return periodStart === undefined && periodEnd === undefined
      ? { reading: { ...common, meter, unit: "bytes" } }
      : { error: "period-unverified" };
  }
  const period = usagePeriod(Date.parse(observedAt));
  if (
    periodStart !== period.periodStart ||
    periodEnd !== period.periodEnd ||
    accountingCutoff <= period.periodStart
  ) {
    return { error: "period-unverified" };
  }
  return { reading: { ...common, meter, unit: "requests", ...period } };
}

/** Qualify a new owner submission against the configured tenancy and server clock. */
export function qualifyOwnerEvidence(
  value: unknown,
  tenancy: string,
  now: number,
  accountUntil: number,
): { reading: OwnerReading } | { error: OwnerEvidenceError } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { error: "invalid-evidence" };
  }
  const { tenancy: submittedTenancy, ...fields } = record(value);
  if (submittedTenancy !== tenancy || !isAllowanceTenancy(tenancy)) {
    return { error: "scope-unverified" };
  }
  const result = ownerObservation(fields);
  if ("error" in result) return result;
  const reading = result.reading;
  if (
    reading.meter === "requests" &&
    reading.periodStart !== usagePeriod(now).periodStart
  ) {
    return { error: "period-unverified" };
  }
  if (Date.parse(reading.observedAt) > now || ownerDeadline(reading) <= now) {
    return { error: "time-unverified" };
  }
  if (
    !Number.isFinite(accountUntil) ||
    accountUntil <= now ||
    accountUntil > now + accountEligibilityAge
  ) {
    return { error: "account-unverified" };
  }
  return {
    reading: {
      ...reading,
      tenancy,
      source: "owner",
      expiresAt: new Date(
        Math.min(accountUntil, ownerDeadline(reading)),
      ).toISOString(),
    },
  };
}

/** Revalidate saved observations while allowing previously valid readings to expire naturally. */
function decodeOwnerEvidence(
  value: unknown,
): Partial<Record<OwnerMeter, SavedOwnerReading>> {
  const evidence = record(value);
  const result: Partial<Record<OwnerMeter, SavedOwnerReading>> = {};
  for (const [meter, item] of Object.entries(evidence)) {
    const { source, expiresAt, ...fields } = record(item);
    const decoded = ownerObservation(fields);
    if (
      "error" in decoded ||
      (meter !== "storage" && meter !== "requests") ||
      meter !== decoded.reading.meter ||
      source !== "owner" ||
      !timestamp(expiresAt) ||
      expiresAt <= decoded.reading.observedAt ||
      Date.parse(expiresAt) > ownerDeadline(decoded.reading)
    ) {
      throw Error("Invalid owner allowance evidence");
    }
    result[meter] = { ...decoded.reading, source, expiresAt };
  }
  return result;
}

/** Project a save result through the fixed public outcome vocabulary. */
export function decodeOwnerEvidenceResult(
  value: unknown,
): { saved: true } | { error: OwnerEvidenceError } {
  const { saved, error } = record(value);
  if (saved === true) return { saved };
  switch (error) {
    case "invalid-evidence":
    case "scope-unverified":
    case "quantity-unverified":
    case "source-unverified":
    case "period-unverified":
    case "time-unverified":
    case "account-unverified":
    case "evidence-conflict":
      return { error };
    default:
      throw Error("Invalid owner allowance outcome");
  }
}

/** Return only declared reading fields. Provider-specific attributes never reach the browser. */
function reading(value: unknown): StorageReading {
  const {
    usedBytes,
    limitBytes,
    observedAt,
    respondedAt,
    accountingCutoff,
    expiresAt,
    source,
  } = record(value);
  if (
    typeof usedBytes !== "number" ||
    !Number.isSafeInteger(usedBytes) ||
    usedBytes < 0 ||
    limitBytes !== storageAllowance ||
    source !== "OCI" ||
    !timestamp(observedAt) ||
    !timestamp(respondedAt) ||
    !timestamp(expiresAt) ||
    (accountingCutoff !== null &&
      (!timestamp(accountingCutoff) || accountingCutoff > respondedAt)) ||
    respondedAt > observedAt ||
    Date.parse(expiresAt) >
      Date.parse(accountingCutoff ?? respondedAt) + 7_200_000 ||
    observedAt >= expiresAt
  ) {
    throw Error("Invalid storage reading");
  }
  return {
    usedBytes,
    limitBytes,
    observedAt,
    respondedAt,
    accountingCutoff,
    expiresAt,
    source,
  };
}

/** Validate units by SKU and require complete billing coverage before a cutoff can qualify. */
function monthlyReading(value: unknown, meter: MonthlyMeter): MonthlyReading {
  const {
    sku,
    used,
    source,
    periodStart,
    periodEnd,
    observedAt,
    respondedAt,
    reportedThrough,
    coverage,
    accountingCutoff,
    expiresAt,
  } = record(value);
  const validSku =
    (sku === requestUsageSku && meter === "requests") ||
    (isOutboundUsageSku(sku) && meter === "outbound");
  if (
    !validSku ||
    typeof used !== "number" ||
    !Number.isSafeInteger(used) ||
    used < 0 ||
    source !== "OCI Usage API" ||
    !timestamp(periodStart) ||
    !timestamp(periodEnd) ||
    !timestamp(observedAt) ||
    !timestamp(respondedAt) ||
    !timestamp(reportedThrough) ||
    !timestamp(expiresAt) ||
    (coverage !== "complete" && coverage !== "partial") ||
    (coverage === "complete"
      ? accountingCutoff !== reportedThrough
      : accountingCutoff !== null || used === 0)
  )
    throw Error("Invalid monthly OCI reading");
  const period = usagePeriod(Date.parse(observedAt));
  const maxExpiry =
    coverage === "complete"
      ? Date.parse(observedAt) + 86_400_000
      : Date.parse(respondedAt) + 7_200_000;
  if (
    periodStart !== period.periodStart ||
    periodEnd !== period.periodEnd ||
    reportedThrough <= periodStart ||
    reportedThrough > respondedAt ||
    respondedAt > observedAt ||
    observedAt >= expiresAt ||
    expiresAt > periodEnd ||
    Date.parse(expiresAt) > maxExpiry
  )
    throw Error("Invalid monthly OCI period");
  return {
    sku,
    used,
    source,
    periodStart,
    periodEnd,
    observedAt,
    respondedAt,
    reportedThrough,
    coverage,
    accountingCutoff: coverage === "complete" ? reportedThrough : null,
    expiresAt,
  };
}

/** A complete retained reading can coexist with the previous attempt's failure. */
function monthlyOutcome(value: unknown, meter: MonthlyMeter): MonthlyOutcome {
  const { gap, reading } = record(value);
  if (
    gap !== null &&
    gap !== "account-unverified" &&
    gap !== "oci-unavailable" &&
    gap !== "response-time-unverified" &&
    gap !== "usage-coverage-unverified" &&
    gap !== "accounting-cutoff-unverified" &&
    !(meter === "outbound" && gap === "outbound-scope-unverified")
  )
    throw Error("Invalid monthly OCI gap");
  const observation = reading === null ? null : monthlyReading(reading, meter);
  if (gap === null && observation?.coverage !== "complete")
    throw Error("Complete monthly OCI coverage is missing");
  return { gap, reading: observation };
}

/** Read independently retained monthly meters when a newer collector has supplied them. */
function decodeMonthly(value: unknown): MonthlyEvidence {
  const { requests, outbound } = record(value);
  return {
    requests: monthlyOutcome(requests, "requests"),
    outbound: monthlyOutcome(outbound, "outbound"),
  };
}

/** Associate new provenance with the latest slot. A migrated pending claim may have no start time. */
function decodeProvenance(
  value: unknown,
  attemptedAt: string | null,
): StorageProvenance {
  const { lastSettledAttemptAt, pending } = record(value);
  if (
    attemptedAt === null ||
    (lastSettledAttemptAt !== null && !timestamp(lastSettledAttemptAt))
  ) {
    throw Error("Invalid storage collection provenance");
  }
  if (pending === null) {
    if (lastSettledAttemptAt !== attemptedAt) {
      throw Error("Invalid settled storage collection");
    }
    return { lastSettledAttemptAt, pending: null };
  }
  const { startedAt, overdueAt, previousObservationStale } = record(pending);
  if (
    (lastSettledAttemptAt !== null && lastSettledAttemptAt >= attemptedAt) ||
    (previousObservationStale !== undefined &&
      previousObservationStale !== true) ||
    (!(startedAt === null && overdueAt === null) &&
      (!timestamp(startedAt) ||
        !timestamp(overdueAt) ||
        startedAt < attemptedAt ||
        overdueAt <= startedAt))
  ) {
    throw Error("Invalid pending storage collection");
  }
  return {
    lastSettledAttemptAt,
    pending: {
      startedAt,
      overdueAt,
      ...(previousObservationStale ? { previousObservationStale } : {}),
    },
  };
}

/** Decode the saved result at each trust boundary and discard unknown attributes. */
export function decodeStorageSnapshot(value: unknown): StorageSnapshot {
  const {
    attemptedAt,
    gap,
    reading: saved,
    provenance,
    monthly,
    ownerEvidence,
    ownerEvidenceTarget,
    ownerEvidenceServerTime,
  } = record(value);
  if (
    (attemptedAt !== null && !timestamp(attemptedAt)) ||
    (ownerEvidenceTarget !== undefined &&
      !isAllowanceTenancy(ownerEvidenceTarget)) ||
    (ownerEvidenceServerTime !== undefined &&
      (ownerEvidenceTarget === undefined ||
        !timestamp(ownerEvidenceServerTime))) ||
    (gap !== null &&
      gap !== "account-unverified" &&
      gap !== "region-coverage-unverified" &&
      gap !== "storage-coverage-unverified" &&
      gap !== "response-time-unverified" &&
      gap !== "accounting-cutoff-unverified" &&
      gap !== "oci-unavailable") ||
    (attemptedAt === null &&
      (gap !== null || saved !== null || monthly !== undefined))
  ) {
    throw Error("Invalid storage snapshot");
  }
  const observation = saved === null ? null : reading(saved);
  if (observation?.accountingCutoff === null && gap === null) {
    throw Error("Storage accounting cutoff is missing");
  }
  let collection: StorageProvenance | undefined;
  if (provenance !== undefined) {
    collection = decodeProvenance(provenance, attemptedAt);
  } else if (
    attemptedAt !== null &&
    gap === null &&
    (!observation || observation.observedAt < attemptedAt)
  ) {
    // A settled success requires an observation at or after its slot, and a settled failure has a gap.
    collection = {
      lastSettledAttemptAt: null,
      pending: { startedAt: null, overdueAt: null },
    };
  }
  return {
    attemptedAt,
    gap,
    reading: observation,
    ...(collection === undefined ? {} : { provenance: collection }),
    ...(monthly === undefined ? {} : { monthly: decodeMonthly(monthly) }),
    ...(ownerEvidence === undefined
      ? {}
      : { ownerEvidence: decodeOwnerEvidence(ownerEvidence) }),
    ...(ownerEvidenceTarget === undefined ? {} : { ownerEvidenceTarget }),
    ...(ownerEvidenceServerTime === undefined
      ? {}
      : { ownerEvidenceServerTime }),
  };
}

/** Determine whether a decoded reading is current using explicit time and observed expiry. */
export function allowanceReadingIsCurrent(
  reading: StorageReading | MonthlyReading | SavedOwnerReading,
  now: number,
  observedThrough = now,
) {
  return (
    reading.accountingCutoff !== null &&
    Date.parse(reading.accountingCutoff) <= now &&
    Date.parse(reading.observedAt) <= now &&
    observedThrough < Date.parse(reading.expiresAt) &&
    (!("periodStart" in reading) ||
      (Date.parse(reading.periodStart) <= now &&
        observedThrough < Date.parse(reading.periodEnd)))
  );
}

/** Qualify a complete automatic observation with a verified settled result. */
export function qualifiedAutomaticAllowance<
  T extends StorageReading | MonthlyReading,
>(
  reading: T | null | undefined,
  gap: StorageGap | MonthlyGap | null | undefined,
  now: number,
  observedThrough = now,
): T | null {
  return gap === null &&
    reading &&
    (!("coverage" in reading) || reading.coverage === "complete") &&
    allowanceReadingIsCurrent(reading, now, observedThrough)
    ? reading
    : null;
}

/** An explicit account eligibility failure applies to the entire saved tenancy. */
export function accountEligibilityUnverified(snapshot: StorageSnapshot) {
  return (
    snapshot.gap === "account-unverified" ||
    snapshot.monthly?.requests.gap === "account-unverified" ||
    snapshot.monthly?.outbound.gap === "account-unverified"
  );
}

/** Owner evidence can cover a meter gap while account eligibility remains verified. */
export function qualifiedOwnerAllowance<Meter extends OwnerMeter>(
  snapshot: StorageSnapshot,
  meter: Meter,
  now: number,
  observedThrough?: number,
): Extract<SavedOwnerReading, { meter: Meter }> | null;

export function qualifiedOwnerAllowance(
  snapshot: StorageSnapshot,
  meter: OwnerMeter,
  now: number,
  observedThrough = now,
): SavedOwnerReading | null {
  const reading = snapshot.ownerEvidence?.[meter];
  return reading?.meter === meter &&
    !accountEligibilityUnverified(snapshot) &&
    allowanceReadingIsCurrent(reading, now, observedThrough)
    ? reading
    : null;
}

/** Resolve saved meters for downstream admission using the caller's server clock. */
export function qualifiedOciAllowances(snapshot: StorageSnapshot, now: number) {
  const pending = snapshot.provenance?.pending;
  const automaticAvailable =
    !pending ||
    (pending.startedAt !== null &&
      pending.overdueAt !== null &&
      !pending.previousObservationStale &&
      now < Date.parse(pending.overdueAt));
  const autoRequests = snapshot.monthly?.requests;
  const autoOutbound = snapshot.monthly?.outbound;
  const automatic = automaticAvailable
    ? {
        storage: qualifiedAutomaticAllowance(
          snapshot.reading,
          snapshot.gap,
          now,
        ),
        requests: qualifiedAutomaticAllowance(
          autoRequests?.reading,
          autoRequests?.gap,
          now,
        ),
        outbound: qualifiedAutomaticAllowance(
          autoOutbound?.reading,
          autoOutbound?.gap,
          now,
        ),
      }
    : { storage: null, requests: null, outbound: null };
  return {
    storage:
      automatic.storage ?? qualifiedOwnerAllowance(snapshot, "storage", now),
    requests:
      automatic.requests ?? qualifiedOwnerAllowance(snapshot, "requests", now),
    outbound: automatic.outbound,
  };
}
