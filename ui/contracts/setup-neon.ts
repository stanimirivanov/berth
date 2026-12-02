/** A named, provider-verified resource offered in owner Setup. */
export interface NeonResource {
  id: string;
  name: string;
}

/** The project and branch selected by the owner. */
export interface NeonTarget {
  project: NeonResource;
  branch: NeonResource;
}

/** Identify the selected branch independently of its display names. */
export function neonTargetIdentity(target: NeonTarget) {
  return { projectId: target.project.id, branchId: target.branch.id };
}

/** The Neon step state. Credential material is never part of this contract. */
export type NeonSetup =
  | { state: "unconnected" }
  | { state: "choose"; projects: NeonResource[]; draft?: string }
  | { state: "connected"; target: NeonTarget }
  | { state: "reconnect" | "unavailable"; target: NeonTarget | null };

/** Narrow a JSON object at the Setup service and browser boundaries. */
export function neonRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Accept Neon IDs that can be used as exactly one path segment. */
export function isNeonId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z\d][a-z\d_-]{0,127}$/i.test(value);
}

/** Retain only the identity and display name from an untrusted resource. */
export function neonResource(value: unknown): NeonResource | undefined {
  const resource = neonRecord(value);
  if (
    isNeonId(resource?.id) &&
    typeof resource.name === "string" &&
    resource.name.trim() &&
    resource.name.length <= 256
  ) {
    return { id: resource.id, name: resource.name };
  }
  return undefined;
}

/** Decode a saved target using both provider resource identities. */
export function neonTarget(value: unknown): NeonTarget | undefined {
  const raw = neonRecord(value);
  const project = neonResource(raw?.project);
  const branch = neonResource(raw?.branch);
  return project && branch ? { project, branch } : undefined;
}
