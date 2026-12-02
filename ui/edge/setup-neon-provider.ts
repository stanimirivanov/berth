import {
  boundedJson,
  discardBody,
  fetchUntilAborted,
} from "../../src/http/bounded-json.js";
import {
  type NeonResource,
  type NeonTarget,
  neonRecord,
  neonResource,
} from "../contracts/setup-neon.js";

/** A bounded, redacted failure from the Neon Management API. */
export class NeonAccessError extends Error {
  readonly reason: "credential-rejected" | "target-inaccessible";

  /** Distinguish invalid access from a credential that cannot reach the requested target. */
  constructor(reason: NeonAccessError["reason"]) {
    super(reason);
    this.reason = reason;
  }
}

/** Read verified resource identities from the fixed Neon Management API. */
export function neonProvider(
  credential: string,
  signal: AbortSignal,
  upstream: typeof fetch,
) {
  /** Keep authenticated reads fresh and discard failed responses without logging their contents. */
  async function get(path: string) {
    const response = await fetchUntilAborted(signal, () =>
      upstream(`https://console.neon.tech/api/v2${path}`, {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${credential}`,
        },
        cache: "no-store",
        redirect: "manual",
        signal,
      }),
    );
    if (!response.ok) {
      discardBody(response.body);
      if (
        response.status === 401 ||
        (path.startsWith("/projects?") &&
          (response.status === 400 || response.status === 403))
      ) {
        throw new NeonAccessError("credential-rejected");
      }
      if (response.status === 403 || response.status === 404) {
        throw new NeonAccessError("target-inaccessible");
      }
      throw Error("Neon read unavailable");
    }
    const value = neonRecord(
      await boundedJson(response.body, signal, 512 * 1024),
    );
    if (!value) throw Error("Invalid Neon response");
    return value;
  }

  /** Follow bounded cursors and require a complete list before offering choices. */
  async function list(projectId?: string): Promise<NeonResource[]> {
    const path = projectId ? `/projects/${projectId}/branches` : "/projects";
    const query = new URLSearchParams({ limit: "100" });
    const resources = new Map<string, NeonResource>();
    for (let page = 0; page < 10; page++) {
      const value = await get(`${path}?${query}`);
      const items = value[projectId ? "branches" : "projects"];
      if (
        !Array.isArray(items) ||
        (!projectId &&
          value.unavailable_project_ids !== undefined &&
          (!Array.isArray(value.unavailable_project_ids) ||
            value.unavailable_project_ids.length))
      ) {
        throw Error("Incomplete Neon resource list");
      }
      for (const item of items) {
        const resource = neonResource(item);
        if (
          !resource ||
          (projectId && neonRecord(item)?.project_id !== projectId)
        ) {
          throw Error("Invalid Neon resource");
        }
        resources.set(resource.id, resource);
      }
      const cursor = neonRecord(value.pagination)?.next;
      if (cursor === undefined || cursor === null || cursor === "")
        return [...resources.values()];
      if (
        typeof cursor !== "string" ||
        cursor.length > 1024 ||
        query.get("cursor") === cursor
      ) {
        throw Error("Invalid Neon cursor");
      }
      query.set("cursor", cursor);
    }
    throw Error("Neon resource list exceeded page limit");
  }

  /** Check both saved identities with exact resource reads before reporting access. */
  async function target(
    projectId: string,
    branchId: string,
  ): Promise<NeonTarget> {
    const projectPath = `/projects/${projectId}`;
    const project = neonResource((await get(projectPath)).project);
    if (project?.id !== projectId) {
      throw new NeonAccessError("target-inaccessible");
    }
    const rawBranch = (await get(`${projectPath}/branches/${branchId}`)).branch;
    const branch = neonResource(rawBranch);
    if (
      branch?.id !== branchId ||
      neonRecord(rawBranch)?.project_id !== projectId
    ) {
      throw new NeonAccessError("target-inaccessible");
    }
    return { project, branch };
  }

  return { list, target };
}
