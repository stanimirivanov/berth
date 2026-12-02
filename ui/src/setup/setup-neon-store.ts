import { patchState, signalStore, withMethods, withState } from "@ngrx/signals";
import type { NeonResource, NeonSetup } from "../../contracts/setup-neon";
import {
  connectNeon,
  NeonSetupRequestError,
  readNeonBranches,
  readNeonSetup,
  saveNeonBranch,
} from "./setup-neon-data-access";

/** Keep visible Neon status and in-progress selections for this visit only. */
interface NeonViewState {
  connection: NeonSetup | null;
  projectId: string;
  branchId: string;
  branches: NeonResource[];
  pending: boolean;
  error: string;
}

const initialState: NeonViewState = {
  connection: null,
  projectId: "",
  branchId: "",
  branches: [],
  pending: false,
  error: "",
};

/** Map the public Setup errors to instructions for the owner. */
function errorMessage(error: unknown) {
  switch (error instanceof NeonSetupRequestError ? error.reason : undefined) {
    case "unauthorized":
      return "Owner sign-in required. Reload Setup to sign in again.";
    case "credential-rejected":
      return "Neon rejected this API key.";
    case "organization-required":
      return "Neon requires an organization ID for this key. Create a project-scoped API key in your Neon organization.";
    case "target-inaccessible":
      return "This API key cannot access the requested Neon project or branch.";
    case "setup-changed":
      return "Neon Setup changed. Reload the Neon connection and try again.";
    case "invalid-request":
      return "Check the Neon API key or selection and try again.";
    default:
      return "Could not reach Neon Setup. Try again.";
  }
}

/** Coordinate Neon Setup requests while keeping credentials out of UI state. */
export const SetupNeonStore = signalStore(
  withState(initialState),
  withMethods((store) => {
    /** Run one request at a time and surface its redacted failure to the owner. */
    async function run(action: () => Promise<void>) {
      if (store.pending()) {
        return;
      }
      patchState(store, { pending: true, error: "" });
      try {
        await action();
      } catch (error) {
        patchState(store, { error: errorMessage(error) });
      } finally {
        patchState(store, { pending: false });
      }
    }

    /** Reset editable choices whenever a fresh connection state is installed. */
    function setConnection(connection: NeonSetup) {
      patchState(store, {
        connection,
        projectId: "",
        branchId: "",
        branches: [],
      });
    }

    return {
      /** Load the saved Neon state when the owner opens Setup. */
      async load() {
        await run(async () => setConnection(await readNeonSetup()));
      },
      /** Verify a key and reload the verified projects or saved target. */
      async connect(credential: string) {
        await run(async () => setConnection(await connectNeon(credential)));
      },
      /** Clear the prior branch selection and fetch options for the chosen project. */
      async selectProject(projectId: string) {
        await run(async () => {
          patchState(store, { projectId, branchId: "", branches: [] });
          if (projectId) {
            patchState(store, { branches: await readNeonBranches(projectId) });
          }
        });
      },
      /** Record the selected branch until the owner saves it. */
      selectBranch(branchId: string) {
        patchState(store, { branchId });
      },
      /** Save the selected project and branch through the protected route. */
      async save() {
        const projectId = store.projectId();
        const branchId = store.branchId();
        if (projectId && branchId) {
          await run(async () =>
            setConnection(await saveNeonBranch(projectId, branchId)),
          );
        }
      },
    };
  }),
);
