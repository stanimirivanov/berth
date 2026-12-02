import { patchState, signalStore, withMethods, withState } from "@ngrx/signals";
import {
  isSetupOciCompartmentName,
  type OciCredential,
  type OciSetup,
} from "../../contracts/setup-oci";
import {
  connectOci,
  OciSetupRequestError,
  readOciSetup,
  saveOciCompartment,
} from "./setup-oci-data-access";
import {
  type SetupProviderAction,
  type SetupProviderError,
  setupErrorHelp,
  setupTargetMessage,
} from "./setup-provider-error";

/** Keep the signed-in visit's visible state and compartment selection only. */
interface OciViewState {
  connection: OciSetup | null;
  candidate: Extract<OciSetup, { state: "choose" }> | null;
  mode: "current" | "change" | "rotate";
  compartmentId: string;
  searchName: string;
  pending: boolean;
  error: SetupProviderError | null;
}

const initialState: OciViewState = {
  connection: null,
  candidate: null,
  mode: "current",
  compartmentId: "",
  searchName: "",
  pending: false,
  error: null,
};

/** Give specific recovery instructions for failures known to Setup. */
export function ociSetupErrorMessage(reason: unknown) {
  switch (reason) {
    case "unauthorized":
      return "Owner sign-in required. Reload Setup to sign in again.";
    case "credential-rejected":
      return "OCI could not authenticate this request. Check the API key details and confirm the tenancy home region.";
    case "credential-unavailable":
      return "The saved OCI key could not be opened. Enter a valid key to reconnect.";
    case "custody-unavailable":
      return "OCI credential storage is unavailable. Restore the Pages Setup credential key, then reload the OCI connection.";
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
      return (
        setupTargetMessage(reason) ?? "Could not verify OCI access. Try again."
      );
  }
}

/** Coordinate the separate OCI Setup step without retaining credentials in UI state. */
export const SetupOciStore = signalStore(
  withState(initialState),
  withMethods((store) => {
    /** Serialize requests and discard protected state once owner access is denied. */
    async function run(
      kind: SetupProviderAction,
      action: () => Promise<OciSetup>,
      searchName = "",
    ) {
      if (store.pending()) {
        return;
      }
      patchState(store, { pending: true, error: null });
      try {
        const connection = await action();
        if (connection.state === "choose" && connection.draft) {
          patchState(store, {
            candidate: connection,
            compartmentId: "",
            searchName,
          });
        } else {
          patchState(store, {
            connection,
            candidate: null,
            mode: "current",
            compartmentId: "",
            searchName: connection.state === "choose" ? searchName : "",
          });
        }
      } catch (failure) {
        const reason =
          failure instanceof OciSetupRequestError ? failure.reason : undefined;
        const error = {
          message: ociSetupErrorMessage(reason),
          help: setupErrorHelp(kind, reason),
        };
        patchState(
          store,
          reason === "unauthorized" ? { ...initialState, error } : { error },
        );
      } finally {
        patchState(store, { pending: false });
      }
    }

    return {
      /** Restore the latest OCI state when opening Setup. */
      async load() {
        await run("connection", readOciSetup);
      },
      /** Replace the saved OCI key only after verification succeeds. */
      async connect(readCredential: () => Promise<OciCredential>) {
        const connection = store.connection();
        const target =
          connection && "target" in connection ? connection.target : null;
        const changing = store.mode() === "change";
        await run("connection", async () =>
          connectOci(await readCredential(), changing, target),
        );
      },
      /** Open or close credential preparation without modifying the saved scope. */
      chooseMode(mode: OciViewState["mode"]) {
        patchState(store, {
          mode,
          candidate: null,
          compartmentId: "",
          searchName: "",
          error: null,
        });
      },
      /** Replace the visible choices with the provider's exact-name matches. */
      async search(name: string) {
        if (name && !isSetupOciCompartmentName(name)) {
          patchState(store, {
            error: {
              message:
                "Enter the exact OCI compartment name, up to 100 letters, numbers, periods, hyphens or underscores.",
              help: "selection",
            },
          });
          return;
        }
        await run(
          "selection",
          () => readOciSetup(name, store.candidate()?.draft),
          name,
        );
      },
      /** Retain the selected compartment until the owner saves it. */
      selectCompartment(compartmentId: string) {
        patchState(store, { compartmentId });
      },
      /** Save the selected compartment under the current OCI connection. */
      async save() {
        const connection = store.candidate() ?? store.connection();
        const compartmentId = store.compartmentId();
        if (connection?.state === "choose") {
          const compartment = connection.compartments.find(
            ({ id }) => id === compartmentId,
          );
          if (compartment) {
            const draft = connection.draft;
            await run(draft ? "activation" : "selection", () =>
              saveOciCompartment(compartment, draft),
            );
          }
        }
      },
    };
  }),
);
