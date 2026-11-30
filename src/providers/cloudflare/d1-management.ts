import { Agent, request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

import type {
  D1DatabaseIdentity,
  D1Inventory,
  D1Management,
  D1OwnedReceipt,
  D1Presence,
  D1Rejected,
  D1RequestKind,
  D1ReserveRequest,
  D1Unknown,
} from "../../application/d1/contract.ts";
import {
  boundedJson,
  discardBody,
  fetchUntilAborted,
} from "../../http/bounded-json.ts";

/** HTTP methods for the scoped D1 management operations. */
type D1Method = "GET" | "POST" | "DELETE";

/** A direct request with the deadline shared across the operation. */
interface D1Request {
  readonly method: D1Method;
  readonly signal: AbortSignal;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

/** Response metadata and stream needed to validate the scoped reply. */
type D1Response = Pick<Response, "status" | "url" | "redirected" | "body">;

/** Trusted composition pins the account and name and can intercept dispatch in fixtures. */
interface D1Connection {
  readonly accountId: string;
  readonly name: string;
  readonly token: string;
  readonly send?: (url: string, init: D1Request) => Promise<D1Response>;
}

/** Send one HTTPS request on a fresh direct connection and stream its response. */
function sendOnce(
  url: string,
  { method, signal, headers, body }: D1Request,
): Promise<D1Response> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      url,
      {
        method,
        headers,
        signal,
        agent: new Agent({ keepAlive: false }),
        rejectUnauthorized: true,
      },
      (message) =>
        resolve({
          status: message.statusCode ?? 0,
          url,
          redirected: false,
          // Node's stream type and the DOM type describe the same runtime stream here.
          body: Readable.toWeb(message, {
            strategy: { highWaterMark: 0 },
          }) as unknown as D1Response["body"],
        }),
    );
    request.once("error", reject);
    request.end(body);
  });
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

const inventoryEnvelopeFields = new Set([
  "account_id",
  "success",
  "errors",
  "messages",
  "result",
  "result_info",
]);
const pageInfoFields = new Set([
  "page",
  "per_page",
  "count",
  "total_count",
  "total_pages",
]);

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

/** Decode a bounded reply and refuse any member a normal JSON parse would silently overwrite. */
function parseUniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const containers: (Set<string> | undefined)[] = [];
  // After syntax validation, a complete string followed by a colon can only be a key.
  for (const [token, colon] of text.matchAll(
    /"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]/gu,
  )) {
    if (token === "{") containers.push(new Set());
    else if (token === "[") containers.push(undefined);
    else if (token === "}" || token === "]") containers.pop();
    else if (colon) {
      const key: string = JSON.parse(token.slice(0, -1));
      const keys = containers.at(-1);
      if (keys?.has(key)) throw Error("Duplicate JSON key");
      keys?.add(key);
    }
  }
  return value;
}

/** An optional account echo must agree with the pinned URL. */
function foreignAccount(value: unknown, accountId: string) {
  return (
    record(value) && "account_id" in value && value.account_id !== accountId
  );
}

/** Decode a complete database identity from the response scoped by its request. */
function decodeDatabaseIdentity(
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

/** Decode a terminal page of the documented page-numbered inventory. */
function decodeInventory(
  body: Record<string, unknown>,
  accountId: string,
): D1Inventory {
  const { result, result_info: page } = body;
  if (
    !Array.isArray(result) ||
    !record(page) ||
    Object.keys(body).some((key) => !inventoryEnvelopeFields.has(key)) ||
    Object.keys(page).some((key) => !pageInfoFields.has(key)) ||
    ("total_pages" in page &&
      page.total_pages !== 1 &&
      !(page.total_pages === 0 && result.length === 0)) ||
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
    const identity = decodeDatabaseIdentity(row, accountId);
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
function decodeFailure(
  method: D1Method,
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
  if (status === 400 && (error.code === 7403 || error.code === 10000))
    return { kind: "unknown", reason: "access" };
  if (status === 404 && error.code === 7404) {
    if (method === "GET") return { kind: "absent" };
    if (method === "DELETE") return { kind: "rejected", reason: "provider" };
  }
  if (method === "POST") {
    if (status === 400 && error.code === 7406)
      return { kind: "rejected", reason: "quota" };
    if (
      (status === 400 && error.code === 7400) ||
      (status === 409 && error.code === 7502)
    )
      return { kind: "rejected", reason: "provider" };
  }
  return { kind: "unknown", reason: "provider-response" };
}

/** Bound all reads and possible writes in one port invocation by the earlier deadline. */
function operationDeadline(signal: AbortSignal) {
  return AbortSignal.any([signal, AbortSignal.timeout(5000)]);
}

/** A committed charge survives a cancelled request. Release the abort listener after either result. */
async function reserveBeforeDeadline(
  reserve: D1ReserveRequest,
  kind: D1RequestKind,
  signal: AbortSignal,
): Promise<boolean> {
  const cancelled = Promise.withResolvers<boolean>();
  const stop = () => cancelled.resolve(false);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([reserve(kind), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Pin all traffic to the configured account and use a single direct request per dispatch. */
export function d1Management(connection: D1Connection): D1Management {
  const { accountId, name, token, send = sendOnce } = connection;
  const validScope = accountPattern.test(accountId) && validName(name);
  const collection = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database`;

  /** Send once, release rejected response bodies, and retain only fixed diagnostic labels. */
  async function request(
    url: string,
    kind: D1RequestKind,
    signal: AbortSignal,
    reserve?: D1ReserveRequest,
  ): Promise<Reply> {
    const method =
      kind === "create" ? "POST" : kind === "delete" ? "DELETE" : "GET";
    if (
      signal.aborted ||
      (reserve && !(await reserveBeforeDeadline(reserve, kind, signal)))
    )
      return { kind: "blocked", reason: "cancelled" };
    let dispatched = false;
    let response: D1Response;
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
      body = await boundedJson(response.body, signal, 65536, parseUniqueJson);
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
    if (!successful) return decodeFailure(method, status, body);
    if (
      body.success !== true ||
      !Array.isArray(body.errors) ||
      body.errors.length !== 0 ||
      !("result" in body)
    )
      return { kind: "unknown", reason: "malformed-response" };
    return { kind: "ok", body };
  }

  /** Read only the first page and require it to cover the full account inventory. */
  async function list(
    signal: AbortSignal,
    reserve?: D1ReserveRequest,
  ): Promise<D1Inventory> {
    if (!validScope) return { kind: "blocked", reason: "invalid-scope" };
    const reply = await request(
      `${collection}?page=1&per_page=${freeDatabaseLimit}`,
      "inventory",
      signal,
      reserve,
    );
    if (reply.kind === "ok") return decodeInventory(reply.body, accountId);
    if (reply.kind === "absent" || reply.kind === "rejected")
      return { kind: "unknown", reason: "provider-response" };
    return reply;
  }

  /** Resolve only a retained receipt within the configured account and name. */
  function receiptUuid(receipt: D1OwnedReceipt): string | undefined {
    if (
      !validScope ||
      (receipt?.source !== "create-response" &&
        receipt?.source !== "synthetic-correlated-create") ||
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
    reserve?: D1ReserveRequest,
  ): Promise<D1Presence> {
    const reply = await request(
      `${collection}/${uuid}`,
      "get",
      signal,
      reserve,
    );
    if (reply.kind === "rejected")
      return { kind: "unknown", reason: "provider-response" };
    if (reply.kind !== "ok") return reply;
    const identity = decodeDatabaseIdentity(reply.body.result, accountId);
    if (!identity) return { kind: "unknown", reason: "malformed-response" };
    if (identity.uuid !== uuid || identity.name !== name)
      return { kind: "unknown", reason: "scope-mismatch" };
    return { kind: "present" };
  }

  return {
    inventory: (signal, reserve) => list(operationDeadline(signal), reserve),
    /** Admit one CREATE using fresh scoped inventory, returning uncertainty after a possible write. */
    async create(allowance, signal, reserve) {
      if (
        !validScope ||
        allowance?.accountId !== accountId ||
        (allowance.expectedName !== undefined &&
          allowance.expectedName !== name)
      )
        return { kind: "blocked", reason: "invalid-scope" };
      if (allowance.plan !== "free")
        return { kind: "blocked", reason: "quota-unverified" };

      const deadline = operationDeadline(signal);
      const reading = await list(deadline, reserve);
      if (reading.kind !== "complete") return reading;
      const { databases } = reading;
      if (databases.some((identity) => identity.name === name))
        return { kind: "blocked", reason: "name-conflict" };
      if (databases.length >= freeDatabaseLimit)
        return { kind: "blocked", reason: "capacity" };

      const reply = await request(collection, "create", deadline, reserve);
      if (reply.kind === "blocked" || reply.kind === "rejected") return reply;
      if (reply.kind === "unknown")
        return { kind: "uncertain", reason: reply.reason };
      if (reply.kind === "absent")
        return { kind: "uncertain", reason: "provider-response" };
      const identity = decodeDatabaseIdentity(reply.body.result, accountId);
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
    async get(receipt, signal, reserve) {
      const uuid = receiptUuid(receipt);
      return uuid
        ? getOwned(uuid, operationDeadline(signal), reserve)
        : { kind: "blocked", reason: "invalid-scope" };
    },
    /** Require emptiness and write exclusion to cover the checked UUID through dispatch. */
    async remove(receipt, proof, signal, reserve) {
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
      const reading = await getOwned(uuid, deadline, reserve);
      if (reading.kind !== "present") return reading;
      const reply = await request(
        `${collection}/${uuid}`,
        "delete",
        deadline,
        reserve,
      );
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
