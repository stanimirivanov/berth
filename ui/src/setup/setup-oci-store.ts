import { patchState, signalStore, withMethods, withState } from "@ngrx/signals";
import type { OciCredential, OciSetup } from "../../contracts/setup-oci";
import {
  connectOci,
  OciSetupRequestError,
  readOciSetup,
  saveOciCompartment,
} from "./setup-oci-data-access";

/** Keep the signed-in visit's visible state and compartment selection only. */
interface OciViewState {
  connection: OciSetup | null;
  compartmentId: string;
  pending: boolean;
  error: string;
}

const initialState: OciViewState = {
  connection: null,
  compartmentId: "",
  pending: false,
  error: "",
};

/** Give specific recovery instructions for failures known to Setup. */
export function ociSetupErrorMessage(reason: unknown) {
  switch (reason) {
    case "unauthorized":
      return "Owner sign-in required. Reload Setup to sign in again.";
    case "credential-rejected":
      return "OCI rejected this API key.";
    case "credential-unavailable":
      return "The saved OCI key could not be opened. Enter a valid key to reconnect.";
    case "tenancy-inaccessible":
      return "This OCI API key cannot verify access to the requested tenancy.";
    case "home-region-mismatch":
      return "OCI could not verify the specified home region for this tenancy.";
    case "namespace-mismatch":
      return "OCI could not verify the Object Storage namespace for this tenancy.";
    case "target-inaccessible":
      return "This OCI API key cannot verify access to the requested compartment and its Object Storage.";
    case "setup-changed":
      return "OCI Setup changed. Reload the OCI connection and try again.";
    case "invalid-request":
      return "Check the OCI key details, PEM file or compartment selection and try again.";
    default:
      return "Could not verify OCI access. Try again.";
  }
}

/** Coordinate the separate OCI Setup step without retaining credentials in UI state. */
export const SetupOciStore = signalStore(
  withState(initialState),
  withMethods((store) => {
    /** Serialize visible changes and keep a saved scope visible through failed requests. */
    async function run(action: () => Promise<OciSetup>) {
      if (store.pending()) {
        return;
      }
      patchState(store, { pending: true, error: "" });
      try {
        const connection = await action();
        patchState(store, { connection, compartmentId: "" });
      } catch (error) {
        const reason =
          error instanceof OciSetupRequestError ? error.reason : undefined;
        patchState(store, { error: ociSetupErrorMessage(reason) });
      } finally {
        patchState(store, { pending: false });
      }
    }

    return {
      /** Restore the latest OCI state when opening Setup. */
      async load() {
        await run(readOciSetup);
      },
      /** Replace the saved OCI key only after verification succeeds. */
      async connect(credential: OciCredential) {
        await run(() => connectOci(credential));
      },
      /** Retain the selected compartment until the owner saves it. */
      selectCompartment(compartmentId: string) {
        patchState(store, { compartmentId });
      },
      /** Save the selected compartment under the current OCI connection. */
      async save() {
        await run(() => saveOciCompartment(store.compartmentId()));
      },
    };
  }),
);
