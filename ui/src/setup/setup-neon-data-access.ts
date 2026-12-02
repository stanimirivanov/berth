import {
  type NeonResource,
  type NeonSetup,
  neonRecord,
  neonResource,
} from "../../contracts/setup-neon";

/** A stable error category from the protected Neon Setup route. */
export class NeonSetupRequestError extends Error {
  /** Keep response details out of the browser UI. */
  constructor(readonly reason: unknown) {
    super("Neon Setup request failed");
  }
}

/** Send credentials only in the same-origin, uncached Setup request body. */
async function requestNeon(
  method: "GET" | "POST" | "PUT",
  search = "",
  input?: object,
) {
  const response = await fetch(`/api/setup/neon${search}`, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    ...(input === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }),
  });
  const value = neonRecord(await response.json());
  if (!response.ok) {
    throw new NeonSetupRequestError(value?.error);
  }
  return value;
}

/** Decode a verified resource list from the private Setup API. */
function resources(value: unknown): NeonResource[] {
  const items = Array.isArray(value) ? value.map(neonResource) : undefined;
  if (items?.every((item) => item !== undefined)) {
    return items;
  }
  throw new Error("Invalid Neon resource list");
}

/** Decode the Neon step state without retaining unexpected response fields. */
function state(value: Record<string, unknown> | undefined): NeonSetup {
  switch (value?.state) {
    case "unconnected":
      return { state: "unconnected" };
    case "choose":
      return { state: "choose", projects: resources(value.projects) };
    case "connected":
    case "reconnect":
    case "unavailable": {
      const target = neonRecord(value.target);
      const project = neonResource(target?.project);
      const branch = neonResource(target?.branch);
      if (project && branch) {
        return { state: value.state, target: { project, branch } };
      }
      if (value.state !== "connected" && value.target === null) {
        return { state: value.state, target: null };
      }
      break;
    }
    default:
      break;
  }
  throw new Error("Invalid Neon Setup response");
}

/** Restore the saved target or current authorized project options. */
export async function readNeonSetup() {
  return state(await requestNeon("GET"));
}

/** Verify a new key and replace the saved key on success. */
export async function connectNeon(credential: string) {
  return state(await requestNeon("POST", "", { credential }));
}

/** Offer branches from the selected Neon project. */
export async function readNeonBranches(projectId: string) {
  const search = new URLSearchParams({ project: projectId });
  return resources((await requestNeon("GET", `?${search}`))?.branches);
}

/** Confirm a provider-verified project and branch on explicit owner selection. */
export async function saveNeonBranch(projectId: string, branchId: string) {
  return state(await requestNeon("PUT", "", { projectId, branchId }));
}
