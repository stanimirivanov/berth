import { Injectable, signal } from "@angular/core";
import { requestSetupDraft } from "./setup-data-access";

type SetupState =
  | "loading"
  | "empty"
  | "saving"
  | "saved"
  | "denied"
  | "load-failed"
  | "save-failed";

/** Keep the Setup route's draft request state in memory. */
@Injectable()
export class SetupStore {
  readonly #state = signal<SetupState>("loading");
  readonly state = this.#state.asReadonly();

  /** Refresh the server-side checkpoint or save the initial draft. */
  async sync(save = false) {
    this.#state.set(save ? "saving" : "loading");
    try {
      this.#state.set(await requestSetupDraft(save));
    } catch {
      this.#state.set(save ? "save-failed" : "load-failed");
    }
  }
}
