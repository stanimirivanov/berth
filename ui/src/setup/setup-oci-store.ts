import { patchState, signalStore, withMethods, withState } from "@ngrx/signals";
import type { SetupOciIntent } from "../../../contracts/setup-oci-verification";
import {
  isSetupOciCompartmentName,
  type OciCredential,
  type OciSetup,
} from "../../contracts/setup-oci";
import { OciSetupRequestError, requestOci } from "./setup-oci-data-access";
import { setupTargetMessage } from "./setup-provider-error";

/** Keep the owner visit's visible state without retaining any entered credential. */
interface OciViewState {
  connection: OciSetup | null;
  mode: SetupOciIntent | null;
  compartmentId: string;
  pending: boolean;
  error: string | null;
}

const initialState: OciViewState = {
  connection: null,
  mode: null,
  compartmentId: "",
  pending: false,
  error: null,
};

/** Describe where the owner can recover a failed or unavailable Setup action. */
export function ociSetupErrorMessage(reason: unknown) {
  switch (reason) {
    case "unauthorized":
      return "Owner sign-in required. Reload Setup to sign in again.";
    case "credential-rejected":
      return "OCI could not authenticate this request. Check the API key details and home region.";
    case "credential-unavailable":
      return "The saved OCI key could not be opened. Prepare a reconnect draft.";
    case "custody-unavailable":
      return "OCI credential storage is unavailable. Restore the Pages Setup credential key.";
    case "tenancy-inaccessible":
    case "home-region-mismatch":
    case "namespace-mismatch":
      return "OCI could not confirm the pinned tenancy, home region and namespace.";
    case "target-inaccessible":
      return "This OCI API key cannot verify access to the selected compartment and its Object Storage.";
    case "managed-unavailable":
      return "Managed OCI verification is unavailable. Check the pinned ledger binding.";
    case "setup-changed":
      return "The saved OCI state changed. Prepare a fresh OCI draft.";
    case "window-required":
      return "Authorize a held window for this exact draft, then refresh OCI status.";
    case "drain-required":
      return "Complete owner drain and re-attestation before activating this draft.";
    case "proof-unavailable":
      return "OCI verification proof is unavailable. Authorize a fresh held verification.";
    case "invalid-request":
      return "Check the OCI key details, PEM file or compartment selection.";
    default:
      return (
        setupTargetMessage(reason) ?? "Could not complete the OCI Setup action."
      );
  }
}

/** Coordinate status, staged verification and publication as distinct owner actions. */
export const SetupOciStore = signalStore(
  withState(initialState),
  withMethods((store) => {
    /** Serialize actions in this visit and clear protected state when owner access is gone. */
    async function run(
      action: () => Promise<OciSetup>,
      resetSelection = false,
    ) {
      if (store.pending()) {
        return;
      }
      patchState(store, { pending: true, error: null });
      try {
        const connection = await action();
        patchState(store, {
          connection,
          mode: null,
          ...(resetSelection && { compartmentId: "" }),
          error: connection.reason
            ? ociSetupErrorMessage(connection.reason)
            : null,
        });
      } catch (failure) {
        const reason =
          failure instanceof OciSetupRequestError ? failure.reason : undefined;
        const error = ociSetupErrorMessage(reason);
        patchState(
          store,
          reason === "unauthorized" ? { ...initialState, error } : { error },
        );
      } finally {
        patchState(store, { pending: false });
      }
    }

    return {
      /** Refresh provider-free durable status on navigation and owner request. */
      load() {
        return run(requestOci);
      },
      /** Choose the next local draft without writing the active target. */
      chooseMode(mode: SetupOciIntent | null) {
        patchState(store, { mode, error: null });
      },
      /** Save the encrypted draft without contacting OCI. */
      prepare(
        intent: SetupOciIntent,
        credential?: () => Promise<OciCredential>,
      ) {
        return run(
          async () =>
            requestOci({
              action: "draft",
              intent,
              ...(credential && { credential: await credential() }),
            }),
          true,
        );
      },
      /** Retain the selected compartment until the owner runs verification. */
      selectCompartment(compartmentId: string) {
        patchState(store, { compartmentId });
      },
      /** Submit the exact held attempt and the requested bounded action. */
      act(
        action: "discover" | "search" | "verify" | "activate" | "seal",
        details?: { name?: string; compartment?: string },
      ) {
        const draft = store.connection()?.draft;
        const window = draft?.window;
        if (!draft || !window) {
          return;
        }
        if (action === "search" && !isSetupOciCompartmentName(details?.name)) {
          patchState(store, {
            error:
              "Enter the exact OCI compartment name, up to 100 letters, numbers, periods, hyphens or underscores.",
          });
          return;
        }
        return run(
          () =>
            requestOci({
              action,
              candidate: draft.candidate,
              window: window.id,
              attempt: window.attempt,
              ...details,
            }),
          action === "search" || action === "discover",
        );
      },
    };
  }),
);
