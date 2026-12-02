import { isSetupTargetRevision } from "../../../contracts/setup-target";
import {
  type NeonResource,
  type NeonSetup,
  type NeonTarget,
  neonRecord,
  neonResource,
  neonTarget,
  neonTargetIdentity,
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
    redirect: "manual",
    ...(input === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }),
  });
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.type === "opaqueredirect"
  ) {
    throw new NeonSetupRequestError("unauthorized");
  }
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
      if (value.draft === undefined || isSetupTargetRevision(value.draft)) {
        return {
          state: "choose",
          projects: resources(value.projects),
          ...(value.draft && { draft: value.draft }),
        };
      }
      break;
    case "connected":
    case "reconnect":
    case "unavailable": {
      const target = neonTarget(value.target);
      if (target) {
        return { state: value.state, target };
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
export async function connectNeon(
  credential: string,
  changing: boolean,
  target: NeonTarget | null,
) {
  return state(
    await requestNeon("POST", "", {
      ...(changing ? { candidateCredential: credential } : { credential }),
      ...(target && { expectedTarget: neonTargetIdentity(target) }),
    }),
  );
}

/** Offer branches from the selected Neon project. */
export async function readNeonBranches(projectId: string, draft?: string) {
  const search = new URLSearchParams({
    project: projectId,
    ...(draft && { draft }),
  });
  return resources((await requestNeon("GET", `?${search}`))?.branches);
}

/** Confirm a provider-verified project and branch on explicit owner selection. */
export async function saveNeonBranch(
  projectId: string,
  branchId: string,
  draft?: string,
) {
  return state(
    await requestNeon("PUT", "", {
      projectId,
      branchId,
      ...(draft && { draft }),
    }),
  );
}
