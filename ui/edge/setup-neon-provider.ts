import { isSetupWriterHost } from "../../contracts/setup-readiness.js";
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
  readonly reason:
    | "credential-rejected"
    | "organization-required"
    | "target-inaccessible";

  /** Tell the owner how to restore access without exposing Neon response details. */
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
  /** Keep authenticated reads fresh and expose only known, redacted access failures. */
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
      const listingProjects = path.startsWith("/projects?");
      if (listingProjects && response.status === 400) {
        const error = neonRecord(
          await boundedJson(response.body, signal, 4096).catch(() => undefined),
        );
        if (error?.message === "org_id is required") {
          throw new NeonAccessError("organization-required");
        }
      } else {
        discardBody(response.body);
      }
      if (
        response.status === 401 ||
        (listingProjects && response.status === 403)
      ) {
        throw new NeonAccessError("credential-rejected");
      }
      if (response.status === 403 || response.status === 404) {
        throw new NeonAccessError("target-inaccessible");
      }
      throw new Error("Neon read unavailable");
    }
    const value = neonRecord(
      await boundedJson(response.body, signal, 512 * 1024),
    );
    if (!value) {
      throw new Error("Invalid Neon response");
    }
    return value;
  }

  /** Follow bounded cursors and require a complete list before offering choices. */
  async function list(projectId?: string): Promise<NeonResource[]> {
    const path = projectId ? `/projects/${projectId}/branches` : "/projects";
    const query = new URLSearchParams({ limit: "100" });
    const resources = new Map<string, NeonResource>();
    const cursors = new Set<string>();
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
        throw new Error("Incomplete Neon resource list");
      }
      for (const item of items) {
        const resource = neonResource(item);
        if (
          !resource ||
          (projectId && neonRecord(item)?.project_id !== projectId)
        ) {
          throw new Error("Invalid Neon resource");
        }
        resources.set(resource.id, resource);
      }
      if (value.pagination === undefined) {
        return [...resources.values()];
      }
      const pagination = neonRecord(value.pagination);
      const cursor = pagination?.[projectId ? "next" : "cursor"];
      if (projectId && pagination && cursor === undefined) {
        return [...resources.values()];
      }
      if (
        typeof cursor !== "string" ||
        cursor.length === 0 ||
        cursor.length > 1024 ||
        cursors.has(cursor)
      ) {
        throw new Error("Invalid Neon cursor");
      }
      cursors.add(cursor);
      query.set("cursor", cursor);
    }
    throw new Error("Neon resource list exceeded page limit");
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

  /** Verify the selected branch's direct read-write endpoint without exposing a connection URL. */
  async function writerHost(
    projectId: string,
    branchId: string,
  ): Promise<string | null> {
    const value = await get(
      `/projects/${projectId}/branches/${branchId}/endpoints`,
    );
    if (!Array.isArray(value.endpoints)) {
      throw new Error("Invalid Neon endpoints response");
    }
    const writers = value.endpoints
      .map(neonRecord)
      .filter((endpoint) => endpoint?.type === "read_write");
    const writer = writers[0];
    return writers.length === 1 &&
      writer?.project_id === projectId &&
      writer.branch_id === branchId &&
      writer.disabled === false &&
      isSetupWriterHost(writer.host)
      ? writer.host
      : null;
  }

  return { list, target, writerHost };
}
