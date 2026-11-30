import assert from "node:assert/strict";
import { Agent } from "node:https";
import { Duplex } from "node:stream";
import { test } from "node:test";

import type { D1Management } from "../src/application/d1/contract.ts";
import { d1Management } from "../src/providers/cloudflare/d1-management.ts";

const accountId = "11111111111111111111111111111111";
const name = "berth-fixture-d1";
const foreignUuid = "11111111-1111-4111-8111-111111111111";
const collection = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database`;
const inventoryUrl = `${collection}?page=1&per_page=10`;
const allowance = { accountId, plan: "free" } as const;

function success(result: unknown, metadata = {}) {
  return Response.json({ success: true, errors: [], result, ...metadata });
}

/** Build a page-one fixture with an optional different account total. */
function listing(databases: unknown[], total = databases.length) {
  return success(databases, {
    result_info: {
      page: 1,
      per_page: 10,
      count: databases.length,
      total_count: total,
    },
  });
}

/** Return queued replies and capture every attempted dispatch in order. */
function intercept(
  responses: Array<Response | Error | (() => Promise<Response>)>,
  scope = { accountId, name },
) {
  const requests: { url: string; method: string; body: unknown }[] = [];
  const port: D1Management = d1Management({
    ...scope,
    token: "d1-fixture-credential",
    send: async (url, init) => {
      requests.push({
        url,
        method: init.method,
        body: init.body,
      });
      const response = responses.shift();
      if (!response) throw Error("Unexpected fixture dispatch");
      if (response instanceof Error) throw response;
      return typeof response === "function" ? response() : response;
    },
  });
  return { port, requests };
}

test("D1 refuses a same-name database and dispatches no CREATE", async () => {
  const { port, requests } = intercept([
    listing([{ name, uuid: foreignUuid }]),
  ]);
  assert.deepEqual(await port.create(allowance, new AbortController().signal), {
    kind: "blocked",
    reason: "name-conflict",
  });
  assert.deepEqual(requests, [
    { url: inventoryUrl, method: "GET", body: undefined },
  ]);
});

const ownedUuid = "22222222-2222-4222-8222-222222222222";
const owned = { name, uuid: ownedUuid };
const receipt = { accountId, ...owned, source: "create-response" } as const;
const ownedUrl = `${collection}/${ownedUuid}`;
const readInventory = { url: inventoryUrl, method: "GET", body: undefined };
const writeCreate = {
  url: collection,
  method: "POST",
  body: JSON.stringify({ name }),
};

test("D1 issues a serializable receipt from one exact CREATE after a complete admission read", async () => {
  const { port, requests } = intercept([listing([]), success(owned)]);
  assert.deepEqual(await port.create(allowance, new AbortController().signal), {
    kind: "created",
    receipt,
  });
  assert.deepEqual(requests, [readInventory, writeCreate]);
});

test("D1 accepts management scope exposed through accessors", async () => {
  const requests: string[] = [];
  class Connection {
    get accountId() {
      return accountId;
    }

    get name() {
      return name;
    }

    readonly token = "d1-fixture-credential";

    async send(url: string) {
      requests.push(url);
      return url === inventoryUrl ? listing([]) : success(owned);
    }
  }
  const port = d1Management(new Connection());
  assert.deepEqual(await port.create(allowance, new AbortController().signal), {
    kind: "created",
    receipt,
  });
  assert.deepEqual(requests, [inventoryUrl, collection]);
});

test("D1 requires verified Free allowance and a complete count with room for one database", async () => {
  const full = Array.from({ length: 10 }, (_, index) => ({
    uuid: `11111111-1111-4111-8111-11111111111${index}`,
    name: `existing-${index}`,
  }));

  for (const [inventory, result] of [
    [listing(full), { kind: "blocked", reason: "capacity" }],
    [listing([], 1), { kind: "unknown", reason: "incomplete-inventory" }],
    [success([]), { kind: "unknown", reason: "incomplete-inventory" }],
    [
      listing([full[0], full[0]]),
      { kind: "unknown", reason: "incomplete-inventory" },
    ],
  ] as const) {
    const { port, requests } = intercept([inventory]);
    assert.deepEqual(
      await port.create(allowance, new AbortController().signal),
      result,
    );
    assert.deepEqual(requests, [readInventory]);
  }
  const { port, requests } = intercept([]);
  assert.deepEqual(
    await port.create(
      { accountId, plan: "unknown" },
      new AbortController().signal,
    ),
    { kind: "blocked", reason: "quota-unverified" },
  );
  assert.deepEqual(requests, []);
});

test("D1 requires a terminal page even when its counts agree", async () => {
  const page = { page: 1, per_page: 10, count: 0, total_count: 0 };
  for (const metadata of [
    { result_info: { ...page, total_pages: 2 } },
    { result_info: { ...page, cursors: { after: "more" } } },
    { result_info: { ...page, next_cursor: "more" } },
    { result_info: { ...page, next_page: 2 } },
    { result_info: page, cursor: "more" },
  ]) {
    const { port, requests } = intercept([success([], metadata)]);
    assert.deepEqual(
      await port.create(allowance, new AbortController().signal),
      { kind: "unknown", reason: "incomplete-inventory" },
    );
    assert.deepEqual(requests, [readInventory]);
  }

  const { port, requests } = intercept([
    success([{ ...owned, jurisdiction: "eu" }], {
      result_info: { ...page, count: 1, total_count: 1, total_pages: 1 },
      account_id: accountId,
      messages: [{ code: 0, message: "fixture" }],
    }),
  ]);
  assert.deepEqual(await port.inventory(new AbortController().signal), {
    kind: "complete",
    accountId,
    databases: [{ accountId, ...owned }],
  });
  assert.deepEqual(requests, [readInventory]);
});

/** Pair an HTTP status with a synthetic single-error Cloudflare envelope. */
function refusal(status: number, code: number) {
  return Response.json(
    { success: false, errors: [{ code, message: "d1-fixture-credential" }] },
    { status },
  );
}

test("D1 preserves ambiguity after one CREATE and never adopts by name", async () => {
  for (const [reply, reason] of [
    [Error("d1-fixture-credential"), "transport"],
    [new Response(null, { status: 204 }), "provider-response"],
    [new Response("not JSON"), "malformed-response"],
    [success({ name }), "malformed-response"],
    [success({ name, uuid: "not-a-uuid" }), "malformed-response"],
    [success({ ...owned, name: "wrong-name" }), "scope-mismatch"],
    [
      success({ ...owned, account_id: "33333333333333333333333333333333" }),
      "scope-mismatch",
    ],
    [success({ ...owned, uuid: foreignUuid }), "scope-mismatch"],
    [new Response(null, { status: 401 }), "access"],
    [refusal(503, 7406), "provider-response"],
  ] as const) {
    const { port, requests } = intercept([
      listing([{ name: "existing", uuid: foreignUuid }]),
      reply,
      listing([owned]),
    ]);
    assert.deepEqual(
      await port.create(allowance, new AbortController().signal),
      {
        kind: "uncertain",
        reason,
      },
    );
    assert.deepEqual(requests, [readInventory, writeCreate]);
  }
});

test("D1 cannot establish ownership from a redirected or substituted response", async () => {
  const signal = new AbortController().signal;
  for (const [reply, reason] of [
    [Response.redirect(ownedUrl, 307), "provider-response"],
    [
      Object.defineProperty(success(owned), "redirected", { value: true }),
      "scope-mismatch",
    ],
    [
      Object.defineProperty(success(owned), "url", { value: ownedUrl }),
      "scope-mismatch",
    ],
  ] as const) {
    const { port, requests } = intercept([listing([]), reply]);
    assert.deepEqual(await port.create(allowance, signal), {
      kind: "uncertain",
      reason,
    });
    assert.deepEqual(requests, [readInventory, writeCreate]);
  }
});

test("D1 rejects duplicate JSON keys in inventory, receipts, and refusals", async () => {
  const signal = new AbortController().signal;
  const inventory = new Response(
    '{"success":false,"success":true,"errors":[],"result":[],"result_info":{"page":1,"per_page":10,"count":0,"total_count":0}}',
  );
  const duplicateInventory = intercept([inventory]);
  assert.deepEqual(await duplicateInventory.port.create(allowance, signal), {
    kind: "unknown",
    reason: "malformed-response",
  });
  assert.deepEqual(duplicateInventory.requests, [readInventory]);

  const valid = JSON.stringify(owned);
  for (const reply of [
    new Response(
      String.raw`{"success":true,"errors":[],"result":{"uuid":"foreign","\u0075uid":"${ownedUuid}","name":"${name}"}}`,
    ),
    new Response(
      `{"success":true,"errors":[],"result":null,"result":${valid}}`,
    ),
    new Response(
      '{"success":false,"errors":[{"code":7500,"code":7406,"message":"fixture"}]}',
      { status: 400 },
    ),
  ]) {
    const { port, requests } = intercept([listing([]), reply]);
    assert.deepEqual(await port.create(allowance, signal), {
      kind: "uncertain",
      reason: "malformed-response",
    });
    assert.deepEqual(requests, [readInventory, writeCreate]);
  }

  const { port } = intercept([
    listing([]),
    success(owned, {
      messages: [{ name: name, message: '"uuid": {}, []' }, { name: name }],
    }),
  ]);
  assert.deepEqual(await port.create(allowance, signal), {
    kind: "created",
    receipt,
  });
});

test("D1 records explicit quota and duplicate-name refusals without another request", async () => {
  for (const [reply, reason] of [
    [refusal(400, 7406), "quota"],
    [refusal(400, 7400), "provider"],
    [refusal(409, 7502), "provider"],
  ] as const) {
    const { port, requests } = intercept([listing([]), reply]);
    assert.deepEqual(
      await port.create(allowance, new AbortController().signal),
      {
        kind: "rejected",
        reason,
      },
    );
    assert.deepEqual(requests, [readInventory, writeCreate]);
  }
});

const readOwned = { url: ownedUrl, method: "GET", body: undefined };
const writeDelete = { url: ownedUrl, method: "DELETE", body: undefined };
const proof = {
  target: { accountId, ...owned },
  empty: true,
  writeExcluded: true,
} as const;

test("D1 reads a rehydrated CREATE receipt by UUID and sends one DELETE after exact preflight", async () => {
  const { port, requests } = intercept([
    success(owned),
    success(owned),
    success({}),
  ]);
  const retained: typeof receipt = JSON.parse(JSON.stringify(receipt));
  const signal = new AbortController().signal;
  assert.deepEqual(await port.get(retained, signal), { kind: "present" });
  assert.deepEqual(await port.remove(retained, proof, signal), {
    kind: "delete-acknowledged",
  });
  assert.deepEqual(requests, [readOwned, readOwned, writeDelete]);
});

test("D1 does not resolve a stale UUID to a same-name replacement", async () => {
  for (const read of [
    refusal(404, 7404),
    success({ name, uuid: foreignUuid }),
  ]) {
    const { port, requests } = intercept([
      read,
      listing([{ name, uuid: foreignUuid }]),
    ]);
    const result = await port.remove(
      receipt,
      proof,
      new AbortController().signal,
    );
    assert.deepEqual(
      result,
      read.status === 404
        ? { kind: "absent" }
        : { kind: "unknown", reason: "scope-mismatch" },
    );
    assert.deepEqual(requests, [readOwned]);
  }
});

test("D1 blocks foreign or malformed scope and a proof for a different UUID before I/O", async () => {
  const { port, requests } = intercept([]);
  const signal = new AbortController().signal;
  const otherAccount = "33333333333333333333333333333333";
  assert.deepEqual(
    await port.create({ ...allowance, accountId: otherAccount }, signal),
    { kind: "blocked", reason: "invalid-scope" },
  );
  for (const foreign of [
    { ...receipt, accountId: otherAccount },
    { ...receipt, name: "another-name" },
    { ...receipt, uuid: "/../" },
    { ...receipt, source: "list-reading" } as unknown as typeof receipt,
  ]) {
    assert.deepEqual(await port.get(foreign, signal), {
      kind: "blocked",
      reason: "invalid-scope",
    });
    assert.deepEqual(await port.remove(foreign, proof, signal), {
      kind: "blocked",
      reason: "invalid-scope",
    });
  }
  for (const invalid of [
    { ...proof, empty: false },
    { ...proof, writeExcluded: false },
    { ...proof, target: { ...proof.target, uuid: foreignUuid } },
    { ...proof, target: { ...proof.target, accountId: otherAccount } },
  ]) {
    assert.deepEqual(await port.remove(receipt, invalid, signal), {
      kind: "blocked",
      reason: "teardown-preconditions",
    });
  }
  assert.deepEqual(requests, []);
  const invalid = intercept([], { accountId: "../different-scope", name });
  assert.deepEqual(await invalid.port.inventory(signal), {
    kind: "blocked",
    reason: "invalid-scope",
  });
  assert.deepEqual(invalid.requests, []);
});

test("D1 inventory and UUID reads distinguish foreign scope, unknown access, and verified absence", async () => {
  const signal = new AbortController().signal;
  const expectedInventory = {
    kind: "complete",
    accountId,
    databases: [{ accountId, ...owned }],
  };
  const { port, requests } = intercept([
    listing([owned]),
    listing([{ ...owned, account_id: "33333333333333333333333333333333" }]),
    new Response(null, { status: 403 }),
    new Response("untyped missing", { status: 404 }),
    refusal(404, 7404),
    success({ uuid: ownedUuid }),
    success({ ...owned, name: "wrong-name" }),
  ]);
  assert.deepEqual(await port.inventory(signal), expectedInventory);
  assert.deepEqual(await port.inventory(signal), {
    kind: "unknown",
    reason: "scope-mismatch",
  });
  assert.deepEqual(await port.get(receipt, signal), {
    kind: "unknown",
    reason: "access",
  });
  assert.deepEqual(await port.get(receipt, signal), {
    kind: "unknown",
    reason: "malformed-response",
  });
  assert.deepEqual(await port.get(receipt, signal), { kind: "absent" });
  assert.deepEqual(await port.get(receipt, signal), {
    kind: "unknown",
    reason: "malformed-response",
  });
  assert.deepEqual(await port.get(receipt, signal), {
    kind: "unknown",
    reason: "scope-mismatch",
  });
  assert.deepEqual(requests, [
    readInventory,
    readInventory,
    readOwned,
    readOwned,
    readOwned,
    readOwned,
    readOwned,
  ]);
});

test("D1 requires the method, HTTP status, and provider refusal code to agree", async () => {
  const signal = new AbortController().signal;
  for (const reply of [
    refusal(409, 7406),
    refusal(422, 7406),
    refusal(400, 7502),
    refusal(409, 7400),
  ]) {
    const { port, requests } = intercept([listing([]), reply]);
    assert.deepEqual(await port.create(allowance, signal), {
      kind: "uncertain",
      reason: "provider-response",
    });
    assert.deepEqual(requests, [readInventory, writeCreate]);
  }

  for (const reply of [refusal(409, 7502), refusal(400, 7400)]) {
    const { port, requests } = intercept([success(owned), reply]);
    assert.deepEqual(await port.remove(receipt, proof, signal), {
      kind: "uncertain",
      reason: "provider-response",
    });
    assert.deepEqual(requests, [readOwned, writeDelete]);
  }
});

test("D1 leaves one DELETE unresolved after a lost or malformed acknowledgment", async () => {
  for (const [reply, reason] of [
    [Error("d1-fixture-credential"), "transport"],
    [success({ uuid: foreignUuid }), "malformed-response"],
    [new Response(null, { status: 403 }), "access"],
  ] as const) {
    const { port, requests } = intercept([
      success(owned),
      reply,
      refusal(404, 7404),
    ]);
    assert.deepEqual(
      await port.remove(receipt, proof, new AbortController().signal),
      {
        kind: "uncertain",
        reason,
      },
    );
    assert.deepEqual(requests, [readOwned, writeDelete]);
  }
});

test("D1 dispatches POST and DELETE once at the socket after HTTP 421", async ({
  mock,
}) => {
  const pages = [await listing([]).text(), "", await success(owned).text(), ""];
  const socketWrites: string[][] = [];
  const unexpectedFetch = mock.method(globalThis, "fetch", async () => {
    throw Error("Unexpected fixture transport");
  });
  const sockets = mock.method(Agent.prototype, "createConnection", () => {
    const reply = pages.shift();
    if (reply === undefined) throw Error("Unexpected fixture connection");
    const status = reply ? "200 OK" : "421 Misdirected Request";
    const writes: string[] = [];
    socketWrites.push(writes);
    let replied = false;

    return new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        writes.push(chunk.toString());
        if (!replied && writes.join("").includes("\r\n\r\n")) {
          replied = true;
          this.push(
            `HTTP/1.1 ${status}\r\nContent-Length: ${Buffer.byteLength(reply)}\r\nConnection: close\r\n\r\n${reply}`,
          );
          this.push(null);
        }
        callback();
      },
    });
  });
  const port = d1Management({
    accountId,
    name,
    token: "d1-fixture-credential",
  });
  const signal = new AbortController().signal;
  const uncertain = { kind: "uncertain", reason: "provider-response" };
  assert.deepEqual(await port.create(allowance, signal), uncertain);
  assert.deepEqual(await port.remove(receipt, proof, signal), uncertain);
  assert.equal(unexpectedFetch.mock.callCount(), 0);
  assert.equal(sockets.mock.callCount(), 4);
  const requests = socketWrites.map((writes) => writes.join(""));
  assert.deepEqual(
    requests.map((request) => request.split("\r\n", 1)[0]),
    [
      `GET ${new URL(inventoryUrl).pathname}?page=1&per_page=10 HTTP/1.1`,
      `POST ${new URL(collection).pathname} HTTP/1.1`,
      `GET ${new URL(ownedUrl).pathname} HTTP/1.1`,
      `DELETE ${new URL(ownedUrl).pathname} HTTP/1.1`,
    ],
  );
  assert.ok(
    requests.every((request) =>
      request.includes("Host: api.cloudflare.com\r\n"),
    ),
  );
  assert.deepEqual(
    requests.map((request) => request.split("\r\n\r\n")[1]),
    ["", JSON.stringify({ name }), "", ""],
  );
});

test("D1 caps response bodies and rejects a failed admission read before CREATE", async () => {
  const { port, requests } = intercept([new Response(" ".repeat(65537))]);
  assert.deepEqual(await port.create(allowance, new AbortController().signal), {
    kind: "unknown",
    reason: "malformed-response",
  });
  assert.deepEqual(requests, [readInventory]);
});

test("D1 honors cancellation before dispatch and while waiting on an uncooperative transport", async () => {
  const controller = new AbortController();
  const { port, requests } = intercept([
    listing([]),
    async () => {
      controller.abort(Error("d1-fixture-credential"));
      return new Promise<Response>(() => {});
    },
  ]);
  assert.deepEqual(await port.inventory(AbortSignal.abort()), {
    kind: "blocked",
    reason: "cancelled",
  });
  assert.deepEqual(requests, []);
  assert.deepEqual(await port.create(allowance, controller.signal), {
    kind: "uncertain",
    reason: "transport",
  });
  assert.deepEqual(requests, [readInventory, writeCreate]);
});

test("D1 does not report a DELETE race as verified read-time absence", async () => {
  const signal = new AbortController().signal;
  const { port, requests } = intercept([
    success(owned),
    refusal(404, 7404),
    refusal(404, 7404),
  ]);
  assert.deepEqual(await port.remove(receipt, proof, signal), {
    kind: "rejected",
    reason: "provider",
  });
  assert.deepEqual(requests, [readOwned, writeDelete]);
  assert.deepEqual(await port.get(receipt, signal), { kind: "absent" });
  assert.deepEqual(requests, [readOwned, writeDelete, readOwned]);
});
