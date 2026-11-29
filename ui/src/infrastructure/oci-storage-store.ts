import { computed, DestroyRef, effect, inject, signal } from "@angular/core";
import {
  patchState,
  signalStore,
  withComputed,
  withMethods,
  withState,
} from "@ngrx/signals";
import {
  accountEligibilityUnverified,
  type MonthlyMeter,
  type MonthlyReading,
  type OwnerEvidenceError,
  type OwnerMeter,
  type OwnerSubmission,
  qualifiedAutomaticAllowance,
  qualifiedOwnerAllowance,
  type SavedOwnerReading,
  type StorageSnapshot,
  usagePeriod,
} from "../../contracts/oci-storage";
import { ownerEvidencePath } from "../owner-access/owner-evidence-path";
import { OWNER_SESSION } from "../owner-access/owner-session";
import {
  type CollectionView,
  monthlyDeadlines,
  monthlyMeterView,
  type OwnerEvidenceView,
} from "./oci-allowance-model";
import { readOciStorage, saveOciAllowance } from "./oci-storage-data-access";

/** Storage evidence belongs to the current Infrastructure visit and owner session. */
interface State {
  snapshot: StorageSnapshot | null;
  loading: boolean;
  unavailable: boolean;
  _clock: number;
  _observedThrough: Record<MonthlyMeter | "storage", number>;
  _claimOverdue: boolean;
  _ownerObservedThrough: Record<OwnerMeter, number>;
  _saving: OwnerMeter | null;
  _saveError: {
    meter: OwnerMeter;
    reason: OwnerEvidenceError | "unavailable";
  } | null;
}

const initial: State = {
  snapshot: null,
  loading: false,
  unavailable: false,
  _clock: 0,
  _observedThrough: { storage: 0, requests: 0, outbound: 0 },
  _claimOverdue: false,
  _ownerObservedThrough: { storage: 0, requests: 0 },
  _saving: null,
  _saveError: null,
};

/** Both storage and monthly readings use the same clock tracking. */
type SavedReading =
  | StorageSnapshot["reading"]
  | MonthlyReading
  | SavedOwnerReading
  | undefined;

/** A clock rollback cannot undo deadlines observed for an unchanged reading or claim. */
function observeClock(
  previous: State,
  snapshot: StorageSnapshot | null,
  now: number,
): Pick<
  State,
  "_clock" | "_observedThrough" | "_claimOverdue" | "_ownerObservedThrough"
> {
  const prior = previous.snapshot;
  const observed = previous._observedThrough;
  const pending = snapshot?.provenance?.pending;
  const sameClaim =
    pending != null &&
    snapshot?.attemptedAt === prior?.attemptedAt &&
    pending.startedAt === prior?.provenance?.pending?.startedAt;
  const overdueAt = pending?.overdueAt;
  return {
    _clock: now,
    _claimOverdue:
      overdueAt != null &&
      (now >= Date.parse(overdueAt) || (sameClaim && previous._claimOverdue)),
    _ownerObservedThrough: {
      storage: readingClock(
        prior?.ownerEvidence?.storage,
        snapshot?.ownerEvidence?.storage,
        previous._ownerObservedThrough.storage,
        now,
      ),
      requests: readingClock(
        prior?.ownerEvidence?.requests,
        snapshot?.ownerEvidence?.requests,
        previous._ownerObservedThrough.requests,
        now,
      ),
    },
    _observedThrough: {
      storage: readingClock(
        prior?.reading,
        snapshot?.reading,
        observed.storage,
        now,
      ),
      requests: readingClock(
        prior?.monthly?.requests.reading,
        snapshot?.monthly?.requests.reading,
        observed.requests,
        now,
      ),
      outbound: readingClock(
        prior?.monthly?.outbound.reading,
        snapshot?.monthly?.outbound.reading,
        observed.outbound,
        now,
      ),
    },
  };
}

/**
 * Keep freshness deadlines tied to an unchanged reading. Timer updates reuse
 * the same object, while the decoder gives refreshed readings a fixed field order.
 */
function readingClock(
  previous: SavedReading,
  reading: SavedReading,
  observedThrough: number,
  now: number,
): number {
  const unchanged =
    reading != null &&
    (reading === previous ||
      (previous != null &&
        JSON.stringify(reading) === JSON.stringify(previous)));
  return unchanged ? Math.max(observedThrough, now) : now;
}

/** Let Infrastructure read storage without changing the inventory list or hosting usage. */
export const OciStorageStore = signalStore(
  withState(initial),
  withComputed((store) => {
    const { snapshot, _clock, _observedThrough, _claimOverdue, unavailable } =
      store;
    const expiry = computed(() => {
      const stamp = snapshot()?.reading?.expiresAt;
      return stamp ? Date.parse(stamp) : Infinity;
    });
    const pendingDeadline = computed(() => {
      const stamp = snapshot()?.provenance?.pending?.overdueAt;
      return stamp ? Date.parse(stamp) : Infinity;
    });
    const collection = computed<CollectionView | null>(() => {
      const attempt = snapshot()?.provenance?.pending;
      if (!attempt) {
        return null;
      }
      if (attempt.startedAt === null) {
        return { status: "unknown", previousObservationStale: true };
      }
      if (_claimOverdue()) {
        return { status: "overdue", previousObservationStale: true };
      }
      return {
        status: "pending",
        previousObservationStale: attempt.previousObservationStale === true,
      };
    });
    const monthly = computed(() => {
      const saved = snapshot();
      const evidence = saved?.monthly;
      const context = {
        now: _clock(),
        unavailable: unavailable(),
        collection: collection(),
        lastSettledAttemptAt: saved?.provenance?.lastSettledAttemptAt ?? null,
      };
      return {
        requests: monthlyMeterView("requests", evidence?.requests, {
          ...context,
          observedThrough: _observedThrough().requests,
        }),
        outbound: monthlyMeterView("outbound", evidence?.outbound, {
          ...context,
          observedThrough: _observedThrough().outbound,
        }),
      };
    });
    const storageCurrent = computed(() => {
      const saved = snapshot();
      return (
        !unavailable() &&
        collection()?.previousObservationStale !== true &&
        qualifiedAutomaticAllowance(
          saved?.reading,
          saved?.gap,
          _clock(),
          _observedThrough().storage,
        ) !== null
      );
    });
    const storageArrived = computed(() => {
      const saved = snapshot()?.reading;
      return !saved || Date.parse(saved.observedAt) <= _clock();
    });

    /** A current automatic reading suppresses the fallback only for its own meter. */
    function ownerView(meter: OwnerMeter): OwnerEvidenceView {
      const saved = snapshot();
      const automatic =
        meter === "storage"
          ? storageCurrent()
          : monthly().requests.status === "Current";
      const reading = automatic
        ? null
        : (saved?.ownerEvidence?.[meter] ?? null);
      const observed = store._ownerObservedThrough()[meter];
      const current =
        saved !== null &&
        reading !== null &&
        !unavailable() &&
        qualifiedOwnerAllowance(saved, meter, _clock(), observed) !== null;
      let staleReason: OwnerEvidenceView["staleReason"] = null;
      if (reading && !current) {
        if (
          reading.meter === "requests" &&
          observed >= Date.parse(reading.periodEnd)
        ) {
          staleReason = "previous-period";
        } else if (observed >= Date.parse(reading.expiresAt)) {
          staleReason = "expired";
        } else if (saved && accountEligibilityUnverified(saved)) {
          staleReason = "account-unverified";
        } else {
          staleReason = unavailable() ? "unavailable" : "awaiting-observation";
        }
      }
      const target =
        ownerEvidencePath !== null &&
        (meter === "storage" || saved?.ownerEvidenceServerTime !== undefined) &&
        !automatic &&
        !current &&
        !unavailable() &&
        !store.loading() &&
        collection()?.status !== "pending"
          ? (saved?.ownerEvidenceTarget ?? null)
          : null;
      const error = store._saveError();
      const saving = store._saving();
      return {
        reading,
        current,
        staleReason,
        target,
        period: usagePeriod(_clock()),
        saveInProgress: saving !== null,
        saving: saving === meter,
        error: error?.meter === meter ? error.reason : null,
      };
    }

    return {
      expired: computed(() => _observedThrough().storage >= expiry()),
      collection,
      monthly,
      storageCurrent,
      storageArrived,
      storageOwner: computed(() => ownerView("storage")),
      requestOwner: computed(() => ownerView("requests")),
      nextDeadline: computed(() => {
        const saved = snapshot();
        const evidence = saved?.monthly;
        const observed = _observedThrough();
        const deadlines = [
          ...(observed.storage < expiry() ? [expiry()] : []),
          ...(_claimOverdue() ? [] : [pendingDeadline()]),
          ...(saved?.ownerEvidenceServerTime
            ? [Date.parse(usagePeriod(_clock()).periodEnd)]
            : []),
        ];
        for (const meter of ["requests", "outbound"] as const) {
          const reading = evidence?.[meter].reading;
          if (!reading) {
            continue;
          }
          const { eligibleAt, expiresAt, periodEnd } =
            monthlyDeadlines(reading);
          if (observed[meter] < expiresAt) {
            deadlines.push(expiresAt, eligibleAt);
          }
          if (observed[meter] < periodEnd) {
            deadlines.push(periodEnd);
          }
        }
        if (saved?.reading) {
          deadlines.push(Date.parse(saved.reading.observedAt));
        }
        for (const meter of ["storage", "requests"] as const) {
          const reading = saved?.ownerEvidence?.[meter];
          if (
            reading &&
            store._ownerObservedThrough()[meter] < Date.parse(reading.expiresAt)
          ) {
            deadlines.push(
              Date.parse(reading.observedAt),
              Date.parse(reading.expiresAt),
            );
          }
        }
        return Math.min(...deadlines.filter((value) => value > _clock()));
      }),
    };
  }),
  withMethods((store) => {
    const owner = inject(OWNER_SESSION);
    let generation = 0;
    const serverClockOrigin = signal<number | null>(null);

    /** Advance the action read's server time with elapsed browser time. */
    function now() {
      const origin = serverClockOrigin();
      return origin === null ? Date.now() : origin + performance.now();
    }

    const unsubscribe = owner.onClear(() => {
      generation++;
      serverClockOrigin.set(null);
      patchState(store, initial);
    });
    inject(DestroyRef).onDestroy(() => {
      generation++;
      unsubscribe();
    });

    effect((onCleanup) => {
      const deadline = store.nextDeadline();
      if (!Number.isFinite(deadline)) {
        return;
      }
      let timer: ReturnType<typeof setTimeout>;

      /** Re-arm the same deadline when a bounded delay or clock change wakes the timer early. */
      function schedule(clock: number) {
        const delay = Math.min(2_147_483_647, Math.max(0, deadline - clock));
        timer = setTimeout(() => {
          const clock = now();
          patchState(store, (previous) =>
            observeClock(previous, previous.snapshot, clock),
          );
          if (clock < deadline) {
            schedule(clock);
          }
        }, delay);
      }

      schedule(now());
      onCleanup(() => clearTimeout(timer));
    });

    /** Read saved evidence and ignore responses from an obsolete session or visit. */
    async function refresh() {
      if (!owner.canRead() || store.loading() || store._saving()) {
        return;
      }
      const attempt = ++generation;
      const isCurrent = () => attempt === generation;
      patchState(store, { loading: true });
      const result = await readOciStorage(owner, isCurrent);
      if (isCurrent()) {
        if (result.kind === "success") {
          const serverTime = result.value.ownerEvidenceServerTime;
          serverClockOrigin.set(
            serverTime === undefined
              ? null
              : Date.parse(serverTime) - performance.now(),
          );
        }
        patchState(store, (previous) => {
          const snapshot =
            result.kind === "success" ? result.value : previous.snapshot;
          return {
            snapshot,
            unavailable: result.kind !== "success",
            loading: false,
            ...observeClock(previous, snapshot, now()),
          };
        });
      }
    }

    return {
      refresh,
      /** Save only a meter currently requesting owner evidence. */
      async submit(submission: OwnerSubmission) {
        const view =
          submission.meter === "storage"
            ? store.storageOwner()
            : store.requestOwner();
        if (
          !view.target ||
          submission.tenancy !== view.target ||
          store._saving()
        ) {
          return;
        }
        const attempt = ++generation;
        const isCurrent = () => attempt === generation;
        patchState(store, { _saving: submission.meter, _saveError: null });
        const result = await saveOciAllowance(owner, submission, isCurrent);
        if (!isCurrent()) {
          return;
        }
        if (result.kind === "success" && "saved" in result.value) {
          patchState(store, { _saving: null });
          await refresh();
        } else {
          patchState(store, {
            _saving: null,
            _saveError: {
              meter: submission.meter,
              reason:
                result.kind === "success" && "error" in result.value
                  ? result.value.error
                  : "unavailable",
            },
          });
        }
      },
    };
  }),
);
