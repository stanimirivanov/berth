import { patchState, signalStore, withMethods, withState } from "@ngrx/signals";
import type { NeonResource, NeonSetup } from "../../contracts/setup-neon";
import {
  connectNeon,
  NeonSetupRequestError,
  readNeonBranches,
  readNeonSetup,
  saveNeonBranch,
} from "./setup-neon-data-access";
import {
  type SetupProviderAction,
  type SetupProviderError,
  setupErrorHelp,
  setupTargetMessage,
} from "./setup-provider-error";

/** Keep visible Neon status and in-progress selections for this visit only. */
interface NeonViewState {
  connection: NeonSetup | null;
  candidate: Extract<NeonSetup, { state: "choose" }> | null;
  changing: boolean;
  projectId: string;
  branchId: string;
  branches: NeonResource[];
  pending: boolean;
  error: SetupProviderError | null;
}

const initialState: NeonViewState = {
  connection: null,
  candidate: null,
  changing: false,
  projectId: "",
  branchId: "",
  branches: [],
  pending: false,
  error: null,
};

/** Map the public Setup errors to instructions for the owner. */
function errorMessage(reason: unknown) {
  switch (reason) {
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
      return (
        setupTargetMessage(reason) ?? "Could not reach Neon Setup. Try again."
      );
  }
}

/** Coordinate Neon Setup requests while keeping credentials out of UI state. */
export const SetupNeonStore = signalStore(
  withState(initialState),
  withMethods((store) => {
    /** Run one request at a time and surface its redacted failure to the owner. */
    async function run(kind: SetupProviderAction, action: () => Promise<void>) {
      if (store.pending()) {
        return;
      }
      patchState(store, { pending: true, error: null });
      try {
        await action();
      } catch (failure) {
        const reason =
          failure instanceof NeonSetupRequestError ? failure.reason : undefined;
        const error = {
          message: errorMessage(reason),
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

    /** Reset editable choices whenever a fresh connection state is installed. */
    function setConnection(connection: NeonSetup) {
      patchState(store, {
        connection,
        candidate: null,
        changing: false,
        projectId: "",
        branchId: "",
        branches: [],
      });
    }

    return {
      /** Load the saved Neon state when the owner opens Setup. */
      async load() {
        await run("connection", async () =>
          setConnection(await readNeonSetup()),
        );
      },
      /** Verify a key and reload the verified projects or saved target. */
      async connect(credential: string) {
        await run("connection", async () => {
          const changing = store.changing();
          const connection = store.connection();
          const target =
            connection && "target" in connection ? connection.target : null;
          const state = await connectNeon(credential, changing, target);
          if (changing && state.state === "choose" && state.draft) {
            patchState(store, {
              candidate: state,
              projectId: "",
              branchId: "",
              branches: [],
            });
          } else {
            setConnection(state);
          }
        });
      },
      /** Toggle replacement preparation without modifying the current connection. */
      changeTarget(changing: boolean) {
        patchState(store, {
          changing,
          candidate: null,
          projectId: "",
          branchId: "",
          branches: [],
          error: null,
        });
      },
      /** Clear the prior branch selection and fetch options for the chosen project. */
      async selectProject(projectId: string) {
        await run("selection", async () => {
          patchState(store, { projectId, branchId: "", branches: [] });
          if (projectId) {
            patchState(store, {
              branches: await readNeonBranches(
                projectId,
                store.candidate()?.draft,
              ),
            });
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
          const draft = store.candidate()?.draft;
          await run(draft ? "activation" : "selection", async () =>
            setConnection(await saveNeonBranch(projectId, branchId, draft)),
          );
        }
      },
    };
  }),
);
