import { DestroyRef, inject } from "@angular/core";
import { patchState, signalStore, withMethods, withState } from "@ngrx/signals";
import type {
  D1FixtureHistory,
  D1FixtureInstance,
  D1FixturePlan,
  D1FixtureRequest,
} from "../../../contracts/d1-fixture";
import { isOperationId } from "../../../contracts/history-fields";
import { OWNER_SESSION } from "../../owner-access/owner-session";
import { requestD1Fixture } from "./d1-fixture-data-access";

/** Protected snapshots and status for the current fixture selection. */
interface State {
  inventory: D1FixtureInstance | null | undefined;
  history: D1FixtureHistory | null;
  plan: D1FixturePlan | null;
  approved: D1FixturePlan | null;
  busy: boolean;
  notice: string;
  visible: boolean;
}

const initial: State = {
  inventory: undefined,
  history: null,
  plan: null,
  approved: null,
  busy: false,
  notice: "",
  visible: false,
};

/** Own the panel's snapshots and serialize fixture requests across URL and access changes. */
export const D1FixtureStore = signalStore(
  withState(initial),
  withMethods((store) => {
    const owner = inject(OWNER_SESSION);
    let generation = 0;
    let inFlight = false;
    let queued: D1FixtureRequest | undefined;

    /** Invalidate replies and discard queued work while the active request settles. */
    function clear() {
      generation++;
      queued = undefined;
      patchState(store, initial);
    }

    const unsubscribe = owner.onClear(clear);
    inject(DestroyRef).onDestroy(() => {
      unsubscribe();
      clear();
    });

    /** Apply only a current result before resuming the latest queued selection. */
    async function run(command: D1FixtureRequest) {
      inFlight = true;
      const request = generation;
      const current = () => request === generation;
      try {
        const result = await requestD1Fixture(owner, command, current);
        if (!current() || result.kind === "discarded") {
          return;
        }
        if (result.kind !== "success") {
          patchState(store, {
            notice:
              result.kind === "missing"
                ? "D1 operation not found."
                : "D1 fixture unavailable.",
          });
          return;
        }
        switch (result.value.kind) {
          case "inventory":
            patchState(store, { inventory: result.value.entry });
            break;
          case "history":
            patchState(store, { history: result.value });
            break;
          case "plan":
            patchState(store, { plan: result.value });
            break;
          case "approved":
            patchState(store, { approved: store.plan(), plan: null });
            break;
          case "rejected":
            patchState(store, { notice: "D1 fixture request rejected." });
            break;
        }
      } finally {
        inFlight = false;
        if (queued) {
          const next = queued;
          queued = undefined;
          void run(next);
        } else if (current()) {
          patchState(store, { busy: false });
        }
      }
    }

    /** Wait for the active request when navigation selects a new read. */
    function enqueue(command: D1FixtureRequest) {
      patchState(store, { busy: true, notice: "" });
      if (inFlight) {
        queued = command;
      } else {
        void run(command);
      }
    }

    return {
      /** Clear the previous view and request the newly selected evidence. */
      select(mode: "inventory" | "history" | null, id: string | null) {
        clear();
        if (mode === null || (mode === "history" && id === null)) {
          return;
        }
        patchState(store, { visible: true });
        if (mode === "inventory") {
          enqueue({ action: "inventory" });
        } else if (isOperationId(id)) {
          enqueue({ action: "history", id });
        } else {
          patchState(store, { notice: "Invalid D1 operation link." });
        }
      },
      /** Refresh Inventory when the panel has no pending request. */
      refresh() {
        if (store.visible() && !store.busy()) {
          enqueue({ action: "inventory" });
        }
      },
      /** Load a review for provisioning or for the exact displayed teardown target. */
      review(instance?: D1FixtureInstance) {
        if (!store.visible() || store.busy() || store.plan()) {
          return;
        }
        enqueue(
          instance
            ? { action: "review-delete", id: instance.id }
            : { action: "review-create" },
        );
      },
      /** Approve only the review the owner can currently see. */
      approve(plan: D1FixturePlan) {
        if (!store.busy() && plan === store.plan()) {
          enqueue({ action: "approve", id: plan.id });
        }
      },
    };
  }),
);
