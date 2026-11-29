import { DestroyRef, inject } from "@angular/core";
import { patchState, signalStore, withMethods, withState } from "@ngrx/signals";
import type { BucketTeardownPlan } from "../../../contracts/bucket-teardown";
import { OWNER_SESSION } from "../../owner-access/owner-session";
import type { InventoryInstance } from "../inventory-model";
import {
  approveTeardownPlan,
  readTeardownReview,
} from "./bucket-teardown-data-access";

/** Keep one row's unsubmitted offer and request status for the current owner session. */
interface State {
  plan: BucketTeardownPlan | null;
  operation: string | null;
  pending: "review" | "approve" | null;
  notice: string;
}

const initial: State = {
  plan: null,
  operation: null,
  pending: null,
  notice: "",
};

/** Own a teardown review for the lifetime of the selected row component. */
export const BucketTeardownStore = signalStore(
  withState(initial),
  withMethods((store) => {
    const owner = inject(OWNER_SESSION);
    let generation = 0;

    /** Clear protected state and invalidate outstanding responses on session change. */
    function clear() {
      generation++;
      patchState(store, initial);
    }

    const unsubscribe = owner.onClear(clear);
    inject(DestroyRef).onDestroy(() => {
      unsubscribe();
      clear();
    });

    return {
      /** Load the exact offer before accepting a separate approval action. */
      async review(row: InventoryInstance) {
        if (store.pending() || store.plan()) {
          return;
        }
        const request = generation;
        const current = () => request === generation;
        patchState(store, { pending: "review", notice: "" });
        const result = await readTeardownReview(owner, row, current);
        if (!current() || result.kind === "discarded") {
          return;
        }
        const plan = result.kind === "success" ? result.value : null;
        patchState(store, {
          pending: null,
          plan,
          notice: plan
            ? "Bucket teardown review ready."
            : "A teardown review could not be prepared. Refresh Inventory to check the latest state and cleanup capacity.",
        });
      },
      /** Keep the saved plan on transport failure so approval can be safely replayed. */
      async approve(plan: BucketTeardownPlan) {
        if (store.pending() || plan !== store.plan() || store.operation()) {
          return;
        }
        const request = generation;
        const current = () => request === generation;
        patchState(store, { pending: "approve", notice: "" });
        const result = await approveTeardownPlan(owner, plan.id, current);
        if (!current() || result.kind === "discarded") {
          return;
        }
        if (result.kind === "success" && result.value.kind === "approved") {
          patchState(store, {
            pending: null,
            operation: result.value.operation,
            notice: "Bucket teardown approved.",
          });
        } else if (result.kind === "success") {
          patchState(store, {
            pending: null,
            plan: null,
            notice:
              "Teardown approval was rejected. Request a fresh review before trying again.",
          });
        } else {
          patchState(store, {
            pending: null,
            notice:
              "Teardown approval could not be confirmed. Retrying this approval opens any operation already recorded for it.",
          });
        }
      },
      /** Release the unsubmitted plan from view. */
      close: clear,
    };
  }),
);
