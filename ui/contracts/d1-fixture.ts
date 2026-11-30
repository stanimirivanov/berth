import { validTimestamp } from "../../contracts/history-fields.js";
import { isOperationId } from "./history-fields.js";

/** Only the separate local fixture build sends requests on this path. */
export const d1FixturePath = "/api/d1-fixture";

/** One empty, unbound sandbox database. */
export const d1FixtureName = "berth-fixture-d1";

/** Same-origin request admitted by the fixture browser, Pages and simulated Neon. */
export type D1FixtureRequest =
  | { action: "inventory" | "review-create" }
  | { action: "history" | "review-delete" | "approve"; id: string };

/** Scope and expiration shown before the owner explicitly approves. */
export interface D1FixturePlan {
  kind: "plan";
  action: "create" | "delete";
  id: string;
  name: string;
  uuid: string | null;
  closesAt: string;
  limit: 2 | 3;
}

/** A current Inventory entry keyed by the stable operation and exact database UUID. */
export interface D1FixtureInstance {
  id: string;
  name: string;
  uuid: string | null;
  presence: "verified" | "uncertain";
}

/** History exposes only projected IDs, dates, fixed outcomes and request counts. */
export interface D1FixtureHistory {
  kind: "history";
  action: "create" | "delete";
  id: string;
  related: string | null;
  name: string;
  uuid: string | null;
  outcome: "active" | "succeeded" | "failed" | "needs-reconciliation";
  needsAttention: boolean;
  authorizedAt: string;
  presenceAt: string | null;
  removalAt: string | null;
  ownerDeleteAt: string | null;
  ownerAbsenceAt: string | null;
  used: number;
  limit: 2 | 3;
}

/** Closed wire results for the local fixture. */
export type D1FixtureResult =
  | D1FixturePlan
  | D1FixtureHistory
  | { kind: "inventory"; entry: D1FixtureInstance | null }
  | { kind: "approved"; id: string }
  | { kind: "rejected" };

/** Read just the fixed route and optional exact operation UUID. */
export function d1FixtureRead(url: URL): D1FixtureRequest | null {
  if (!url.search) return { action: "inventory" };
  const id = url.searchParams.get("operation");
  return url.search === `?operation=${id}` && isOperationId(id)
    ? { action: "history", id }
    : null;
}

/** Accept a closed action envelope with one exact target and no extra fields. */
export function d1FixtureAction(input: unknown): D1FixtureRequest | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { action, id } = input as Record<string, unknown>;
  const count = Object.keys(input).length;
  if (action === "review-create" && count === 1) return { action };
  if (
    (action === "review-delete" || action === "approve") &&
    count === 2 &&
    isOperationId(id)
  )
    return { action, id };
  return null;
}

/** Pick out only a fixture inventory identity and its projected presence state. */
function instance(value: unknown): D1FixtureInstance {
  const { id, name, uuid, presence } = value as Partial<D1FixtureInstance>;
  if (
    !isOperationId(id) ||
    name !== d1FixtureName ||
    !(uuid === null || isOperationId(uuid)) ||
    !(presence === "uncertain" || (presence === "verified" && uuid !== null))
  )
    throw Error("Invalid fixture instance");
  return { id, name, uuid, presence };
}

/** Validate and project the response for the exact request. */
export function d1FixtureResult(
  value: unknown,
  request: D1FixtureRequest,
): D1FixtureResult {
  const data = value as D1FixtureResult;
  if (data.kind === "rejected") return { kind: "rejected" };
  if (request.action === "inventory" && data.kind === "inventory") {
    return {
      kind: "inventory",
      entry: data.entry === null ? null : instance(data.entry),
    };
  }
  if (
    request.action === "approve" &&
    data.kind === "approved" &&
    data.id === request.id
  ) {
    return { kind: "approved", id: data.id };
  }
  if (
    data.kind === "plan" &&
    ((request.action === "review-create" &&
      data.action === "create" &&
      data.uuid === null &&
      data.limit === 2) ||
      (request.action === "review-delete" &&
        data.action === "delete" &&
        isOperationId(data.uuid) &&
        data.limit === 3)) &&
    isOperationId(data.id) &&
    data.name === d1FixtureName &&
    validTimestamp(data.closesAt)
  ) {
    const { kind, action, id, name, uuid, closesAt, limit } = data;
    return { kind, action, id, name, uuid, closesAt, limit };
  }
  if (
    request.action === "history" &&
    data.kind === "history" &&
    data.id === request.id &&
    (data.related === null ||
      (isOperationId(data.related) && data.related !== data.id)) &&
    (data.action === "create" ||
      (data.action === "delete" && data.related !== null)) &&
    data.name === d1FixtureName &&
    (data.uuid === null || isOperationId(data.uuid)) &&
    ["active", "succeeded", "failed", "needs-reconciliation"].includes(
      data.outcome,
    ) &&
    typeof data.needsAttention === "boolean" &&
    validTimestamp(data.authorizedAt) &&
    [
      data.presenceAt,
      data.removalAt,
      data.ownerDeleteAt,
      data.ownerAbsenceAt,
    ].every((date) => date === null || validTimestamp(date)) &&
    data.limit === (data.action === "create" ? 2 : 3) &&
    Number.isInteger(data.used) &&
    data.used >= 0 &&
    data.used <= data.limit
  ) {
    const {
      kind,
      action,
      id,
      related,
      name,
      uuid,
      outcome,
      needsAttention,
      authorizedAt,
      presenceAt,
      removalAt,
      ownerDeleteAt,
      ownerAbsenceAt,
      used,
      limit,
    } = data;
    return {
      kind,
      action,
      id,
      related,
      name,
      uuid,
      outcome,
      needsAttention,
      authorizedAt,
      presenceAt,
      removalAt,
      ownerDeleteAt,
      ownerAbsenceAt,
      used,
      limit,
    };
  }
  throw Error("Invalid fixture result");
}
