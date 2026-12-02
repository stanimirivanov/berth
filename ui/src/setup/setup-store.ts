import { patchState, signalStore, withMethods, withState } from "@ngrx/signals";
import { requestSetupDraft } from "./setup-data-access";

/** The status of the draft request during one visit to Setup. */
type SetupState =
  | "loading"
  | "empty"
  | "saving"
  | "saved"
  | "denied"
  | "load-failed"
  | "save-failed";

/** Keep the Setup route's draft request state in memory. */
export const SetupStore = signalStore(
  withState<{ status: SetupState }>({ status: "loading" }),
  withMethods((store) => ({
    /** Read the saved draft when entering Setup or retrying a failed read. */
    async loadDraft() {
      patchState(store, { status: "loading" });
      try {
        patchState(store, { status: await requestSetupDraft("GET") });
      } catch {
        patchState(store, { status: "load-failed" });
      }
    },
    /** Record the initial draft checkpoint on an explicit owner action. */
    async startSetup() {
      patchState(store, { status: "saving" });
      try {
        patchState(store, { status: await requestSetupDraft("PUT") });
      } catch {
        patchState(store, { status: "save-failed" });
      }
    },
  })),
);
