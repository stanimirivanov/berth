import { computed, DestroyRef, inject } from "@angular/core";
import {
  patchState,
  signalStore,
  withComputed,
  withMethods,
  withState,
} from "@ngrx/signals";
import type { SetupReadiness } from "../../contracts/setup-readiness";
import {
  readSetupReadiness,
  SetupReadinessDenied,
} from "./setup-readiness-data-access";

/** Keep History navigation and the transient creation result for this Setup visit. */
interface ReadinessState {
  result: SetupReadiness | null;
  pending: boolean;
  targetWrites: number;
  error: string;
}

const initial: ReadinessState = {
  result: null,
  pending: false,
  targetWrites: 0,
  error: "",
};

/** Refresh owner readiness, retiring attested state when its targets or deadline change. */
export const SetupReadinessStore = signalStore(
  withState(initial),
  withComputed(({ pending, targetWrites }) => ({
    checkDisabled: computed(() => pending() || targetWrites() > 0),
  })),
  withMethods((store) => {
    let generation = 0;
    let destroyed = false;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    inject(DestroyRef).onDestroy(() => {
      destroyed = true;
      clearTimeout(expiry);
    });

    /** Discard creation status and any pending check while retaining History navigation. */
    function invalidateCheck() {
      generation++;
      clearTimeout(expiry);
      const previous = store.result();
      if (previous) {
        patchState(store, {
          result: {
            operationsOrigin: previous.operationsOrigin,
            creation: "check-required",
          },
        });
      }
    }

    /** Keep navigation reads and explicit readiness checks separate at the HTTP boundary. */
    async function load(method: "GET" | "POST") {
      const check = method === "POST";
      if (store.pending() || (check && store.targetWrites() > 0)) {
        return;
      }
      if (check) {
        invalidateCheck();
      }
      const request = generation;
      const started = performance.now();
      const current = () => !destroyed && (!check || request === generation);
      patchState(store, { pending: true, error: "" });
      try {
        const result = await readSetupReadiness(method);
        if (!current()) {
          return;
        }
        patchState(store, { result });
        if (result.creation === "review-available") {
          // The confirmation is written during this request. Count from its start
          // to avoid overstating validity due to transport delay or wall clock skew.
          const remaining = result.validForMs - (performance.now() - started);
          if (remaining <= 0) {
            invalidateCheck();
          } else {
            expiry = setTimeout(invalidateCheck, Math.floor(remaining));
          }
        }
      } catch (error) {
        if (current()) {
          if (error instanceof SetupReadinessDenied) {
            patchState(store, {
              result: null,
              error: "Owner sign-in required. Reload Setup to sign in again.",
            });
          } else {
            patchState(store, {
              error: "Could not check operation readiness. Try again.",
            });
          }
        }
      } finally {
        if (!destroyed) {
          patchState(store, { pending: false });
        }
      }
    }

    return {
      /** Load navigation before running any provider checks. */
      loadNavigation() {
        return load("GET");
      },
      /** Check the managed runtime only when requested by the owner. */
      check() {
        return load("POST");
      },
      /** Hold checks through writes and discard results from before those writes. */
      targetWrite(pending: boolean) {
        if (pending) {
          invalidateCheck();
        }
        patchState(store, {
          targetWrites: store.targetWrites() + (pending ? 1 : -1),
          error: "",
        });
      },
    };
  }),
);
