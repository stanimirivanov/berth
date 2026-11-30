import type {
  D1CreateReceipt,
  D1DatabaseIdentity,
  D1Inventory,
  D1Management,
  D1Presence,
  D1Rejected,
  D1Unknown,
} from "../../application/d1/contract.ts";
import {
  boundedJson,
  discardBody,
  fetchUntilAborted,
} from "../../http/bounded-json.ts";

/** Trusted composition pins the account, database name, and single-dispatch transport. */
interface D1Connection {
  readonly accountId: string;
  readonly name: string;
  readonly token: string;
  readonly send: (url: string, init: RequestInit) => Promise<Response>;
}

/** The control plane response after checking scope and its status and envelope. */
type Reply =
  | { kind: "ok"; body: Record<string, unknown> }
  | { kind: "absent" }
  | { kind: "blocked"; reason: "cancelled" }
  | D1Rejected
  | D1Unknown;

/** Cloudflare path segments use canonical account tags and database UUIDs. */
const accountPattern = /^[0-9a-f]{32}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const freeDatabaseLimit = 10;

/** Identify a JSON object without accepting an array as an envelope or row. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Names are compared as received. Exclude empty, oversized and control data. */
function validName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 128 &&
    value.trim() === value &&
    value.length > 0 &&
    Array.from(value).every(
      (character) => character >= " " && character !== "\x7f",
    )
  );
}

/** An optional account echo must agree with the pinned URL. */
function foreignAccount(value: unknown, accountId: string) {
  return (
    record(value) && "account_id" in value && value.account_id !== accountId
  );
}

/** Decode a complete database identity from the response scoped by its request. */
function database(
  value: unknown,
  accountId: string,
): D1DatabaseIdentity | undefined {
  if (
    !record(value) ||
    !validName(value.name) ||
    typeof value.uuid !== "string" ||
    !uuidPattern.test(value.uuid)
  )
    return undefined;

  return { accountId, name: value.name, uuid: value.uuid };
}

/** Decode complete unfiltered coverage within one Free-plan page. */
function inventory(
  { result, result_info: page }: Record<string, unknown>,
  accountId: string,
): D1Inventory {
  if (
    !Array.isArray(result) ||
    !record(page) ||
    page.page !== 1 ||
    page.per_page !== freeDatabaseLimit ||
    page.count !== result.length ||
    page.total_count !== result.length ||
    result.length > freeDatabaseLimit
  )
    return { kind: "unknown", reason: "incomplete-inventory" };

  const databases: D1DatabaseIdentity[] = [];
  const uuids = new Set<string>();
  const names = new Set<string>();
  for (const row of result) {
    if (foreignAccount(row, accountId))
      return { kind: "unknown", reason: "scope-mismatch" };
    const identity = database(row, accountId);
    if (!identity) return { kind: "unknown", reason: "malformed-response" };
    if (uuids.has(identity.uuid) || names.has(identity.name))
      return { kind: "unknown", reason: "incomplete-inventory" };
    uuids.add(identity.uuid);
    names.add(identity.name);
    databases.push(identity);
  }
  return { kind: "complete", accountId, databases };
}

/** Classify only recognized Cloudflare failures with a coherent HTTP status and error envelope. */
function failure(
  method: string,
  status: number,
  body: Record<string, unknown>,
): Reply {
  if (
    body.success !== false ||
    (body.result !== undefined && body.result !== null) ||
    !Array.isArray(body.errors) ||
    body.errors.length !== 1
  )
    return { kind: "unknown", reason: "malformed-response" };
  const [error] = body.errors;
  if (
    !record(error) ||
    !Number.isSafeInteger(error.code) ||
    typeof error.message !== "string"
  )
    return { kind: "unknown", reason: "malformed-response" };
  if (error.code === 7403 || error.code === 10000)
    return { kind: "unknown", reason: "access" };
  if (status === 404) {
    if (error.code === 7404 && method === "GET") return { kind: "absent" };
    if (error.code === 7404 && method === "DELETE")
      return { kind: "rejected", reason: "provider" };
    return { kind: "unknown", reason: "provider-response" };
  }
  if (method === "POST" && error.code === 7406)
    return { kind: "rejected", reason: "quota" };
  if (method !== "GET" && (error.code === 7400 || error.code === 7502))
    return { kind: "rejected", reason: "provider" };
  return { kind: "unknown", reason: "provider-response" };
}

/** Bound all reads and possible writes in one port invocation by the earlier deadline. */
function operationDeadline(signal: AbortSignal) {
  return AbortSignal.any([signal, AbortSignal.timeout(5000)]);
}

/** Make a scoped D1 adapter with an explicitly supplied HTTP transport. */
export function d1Management(connection: D1Connection): D1Management {
  const { accountId, name, token, send } = connection;
  const validScope = accountPattern.test(accountId) && validName(name);
  const collection = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database`;

  /** Send once, release rejected response bodies, and retain only fixed diagnostic labels. */
  async function request(
    url: string,
    method: "GET" | "POST" | "DELETE",
    signal: AbortSignal,
  ): Promise<Reply> {
    let dispatched = false;
    let response: Response;
    try {
      response = await fetchUntilAborted(signal, () => {
        dispatched = true;
        return send(url, {
          method,
          headers:
            method === "POST"
              ? {
                  Authorization: `Bearer ${token}`,
                  "Content-Type": "application/json",
                }
              : { Authorization: `Bearer ${token}` },
          ...(method === "POST" && { body: JSON.stringify({ name }) }),
          cache: "no-store",
          redirect: "error",
          signal,
        });
      });
    } catch {
      return dispatched
        ? { kind: "unknown", reason: "transport" }
        : { kind: "blocked", reason: "cancelled" };
    }

    const { status } = response;
    if (response.redirected || (response.url !== "" && response.url !== url)) {
      discardBody(response.body);
      return { kind: "unknown", reason: "scope-mismatch" };
    }
    if (status === 401 || status === 403) {
      discardBody(response.body);
      return { kind: "unknown", reason: "access" };
    }
    const successful = status === 200 || (method === "POST" && status === 201);
    if (
      !successful &&
      status !== 400 &&
      status !== 404 &&
      status !== 409 &&
      status !== 422
    ) {
      discardBody(response.body);
      return { kind: "unknown", reason: "provider-response" };
    }
    let body: unknown;
    try {
      body = await boundedJson(response.body, signal, 65536);
    } catch {
      return {
        kind: "unknown",
        reason: signal.aborted ? "transport" : "malformed-response",
      };
    }
    if (!record(body)) return { kind: "unknown", reason: "malformed-response" };
    if (
      foreignAccount(body, accountId) ||
      foreignAccount(body.result, accountId)
    )
      return { kind: "unknown", reason: "scope-mismatch" };
    if (!successful) return failure(method, status, body);
    if (
      body.success !== true ||
      !Array.isArray(body.errors) ||
      body.errors.length !== 0 ||
      !("result" in body)
    )
      return { kind: "unknown", reason: "malformed-response" };
    return { kind: "ok", body };
  }

  /** Read the bounded account collection under the calling operation's deadline. */
  async function list(signal: AbortSignal): Promise<D1Inventory> {
    if (!validScope) return { kind: "blocked", reason: "invalid-scope" };
    const reply = await request(
      `${collection}?page=1&per_page=${freeDatabaseLimit}`,
      "GET",
      signal,
    );
    if (reply.kind === "ok") return inventory(reply.body, accountId);
    if (reply.kind === "absent" || reply.kind === "rejected")
      return { kind: "unknown", reason: "provider-response" };
    return reply;
  }

  /** Resolve only a retained receipt within the configured account and name. */
  function receiptUuid(receipt: D1CreateReceipt): string | undefined {
    if (
      !validScope ||
      receipt?.source !== "create-response" ||
      receipt.accountId !== accountId ||
      receipt.name !== name ||
      typeof receipt.uuid !== "string" ||
      !uuidPattern.test(receipt.uuid)
    )
      return undefined;
    return receipt.uuid;
  }

  /** Verify the identity returned by exact UUID without consulting names in listings. */
  async function getOwned(
    uuid: string,
    signal: AbortSignal,
  ): Promise<D1Presence> {
    const reply = await request(`${collection}/${uuid}`, "GET", signal);
    if (reply.kind === "rejected")
      return { kind: "unknown", reason: "provider-response" };
    if (reply.kind !== "ok") return reply;
    const identity = database(reply.body.result, accountId);
    if (!identity) return { kind: "unknown", reason: "malformed-response" };
    if (identity.uuid !== uuid || identity.name !== name)
      return { kind: "unknown", reason: "scope-mismatch" };
    return { kind: "present" };
  }

  return {
    inventory: (signal) => list(operationDeadline(signal)),
    /** Admit one CREATE using fresh scoped inventory, returning uncertainty after a possible write. */
    async create(allowance, signal) {
      if (!validScope || allowance?.accountId !== accountId)
        return { kind: "blocked", reason: "invalid-scope" };
      if (allowance.plan !== "free")
        return { kind: "blocked", reason: "quota-unverified" };

      const deadline = operationDeadline(signal);
      const reading = await list(deadline);
      if (reading.kind !== "complete") return reading;
      const { databases } = reading;
      if (databases.some((identity) => identity.name === name))
        return { kind: "blocked", reason: "name-conflict" };
      if (databases.length >= freeDatabaseLimit)
        return { kind: "blocked", reason: "capacity" };

      const reply = await request(collection, "POST", deadline);
      if (reply.kind === "blocked" || reply.kind === "rejected") return reply;
      if (reply.kind === "unknown")
        return { kind: "uncertain", reason: reply.reason };
      if (reply.kind === "absent")
        return { kind: "uncertain", reason: "provider-response" };
      const identity = database(reply.body.result, accountId);
      if (!identity) return { kind: "uncertain", reason: "malformed-response" };
      if (
        identity.name !== name ||
        databases.some(({ uuid }) => uuid === identity.uuid)
      )
        return { kind: "uncertain", reason: "scope-mismatch" };
      return {
        kind: "created",
        receipt: { ...identity, source: "create-response" },
      };
    },
    /** Rehydrate the trusted receipt's exact UUID within the pinned scope. */
    async get(receipt, signal) {
      const uuid = receiptUuid(receipt);
      return uuid
        ? getOwned(uuid, operationDeadline(signal))
        : { kind: "blocked", reason: "invalid-scope" };
    },
    /** Require emptiness and write exclusion to cover the checked UUID through dispatch. */
    async remove(receipt, proof, signal) {
      const uuid = receiptUuid(receipt);
      if (!uuid) return { kind: "blocked", reason: "invalid-scope" };
      if (
        proof?.target?.accountId !== accountId ||
        proof.target.name !== name ||
        proof.target.uuid !== uuid ||
        proof.empty !== true ||
        proof.writeExcluded !== true
      )
        return { kind: "blocked", reason: "teardown-preconditions" };

      const deadline = operationDeadline(signal);
      const reading = await getOwned(uuid, deadline);
      if (reading.kind !== "present") return reading;
      const reply = await request(`${collection}/${uuid}`, "DELETE", deadline);
      if (reply.kind === "unknown")
        return { kind: "uncertain", reason: reply.reason };
      if (reply.kind !== "ok") return reply;
      if (
        reply.body.result !== null &&
        (!record(reply.body.result) ||
          Object.keys(reply.body.result).length !== 0)
      )
        return { kind: "uncertain", reason: "malformed-response" };
      return { kind: "delete-acknowledged" };
    },
  };
}
