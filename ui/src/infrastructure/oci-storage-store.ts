import { computed, DestroyRef, effect, inject } from "@angular/core";
import {
  patchState,
  signalStore,
  withComputed,
  withMethods,
  withState,
} from "@ngrx/signals";
import type {
  MonthlyMeter,
  MonthlyReading,
  StorageSnapshot,
} from "../../contracts/oci-storage";
import { OWNER_SESSION } from "../owner-access/owner-session";
import {
  type CollectionView,
  monthlyDeadlines,
  monthlyMeterView,
} from "./oci-allowance-model";
import { readOciStorage } from "./oci-storage-data-access";

/** Storage evidence belongs to the current Infrastructure visit and owner session. */
interface State {
  snapshot: StorageSnapshot | null;
  loading: boolean;
  unavailable: boolean;
  _clock: number;
  _observedThrough: Record<MonthlyMeter | "storage", number>;
  _claimOverdue: boolean;
}

const initial: State = {
  snapshot: null,
  loading: false,
  unavailable: false,
  _clock: 0,
  _observedThrough: { storage: 0, requests: 0, outbound: 0 },
  _claimOverdue: false,
};

/** Both storage and monthly readings use the same clock tracking. */
type SavedReading = StorageSnapshot["reading"] | MonthlyReading | undefined;

/** A clock rollback cannot undo deadlines observed for an unchanged reading or claim. */
function observeClock(
  previous: State,
  snapshot: StorageSnapshot | null,
  now: number,
): Pick<State, "_clock" | "_observedThrough" | "_claimOverdue"> {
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
    return {
      expired: computed(() => _observedThrough().storage >= expiry()),
      collection,
      monthly: computed(() => {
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
      }),
      nextDeadline: computed(() => {
        const evidence = snapshot()?.monthly;
        const observed = _observedThrough();
        const deadlines = [
          ...(observed.storage < expiry() ? [expiry()] : []),
          ...(_claimOverdue() ? [] : [pendingDeadline()]),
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
        return Math.min(...deadlines.filter((value) => value > _clock()));
      }),
    };
  }),
  withMethods((store) => {
    const owner = inject(OWNER_SESSION);
    let generation = 0;

    const unsubscribe = owner.onClear(() => {
      generation++;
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
      function schedule(now: number) {
        const delay = Math.min(2_147_483_647, Math.max(0, deadline - now));
        timer = setTimeout(() => {
          const clock = Date.now();
          patchState(store, (previous) =>
            observeClock(previous, previous.snapshot, clock),
          );
          if (clock < deadline) {
            schedule(clock);
          }
        }, delay);
      }

      schedule(Date.now());
      onCleanup(() => clearTimeout(timer));
    });

    return {
      /** Read saved evidence and ignore responses from an obsolete session or visit. */
      async refresh() {
        if (!owner.canRead() || store.loading()) {
          return;
        }
        const attempt = ++generation;
        const isCurrent = () => attempt === generation;
        patchState(store, { loading: true });
        const result = await readOciStorage(owner, isCurrent);
        if (isCurrent()) {
          patchState(store, (previous) => {
            const snapshot =
              result.kind === "success" ? result.value : previous.snapshot;
            return {
              snapshot,
              unavailable: result.kind !== "success",
              loading: false,
              ...observeClock(previous, snapshot, Date.now()),
            };
          });
        }
      },
    };
  }),
);
