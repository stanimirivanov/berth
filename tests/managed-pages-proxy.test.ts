import assert from "node:assert/strict";
import test from "node:test";
import { onRequest } from "../ui/functions/api/[[managed]].ts";

const site = "https://berth-managed.example";
const service = "https://fixture-managed.compute.us-east-2.aws.neon.tech";
const env = {
  BERTH_HISTORY_SITE_ORIGIN: site,
  BERTH_BUCKET_NEON_ORIGIN: service,
  BERTH_BUCKET_ACCESS_TOKEN: "b".repeat(48),
  BERTH_BUCKET_READ_UPSTREAM_TOKEN: "r".repeat(48),
  BERTH_BUCKET_ACTION_UPSTREAM_TOKEN: "w".repeat(48),
};
const plan = "11111111-1111-4111-8111-111111111111";
const operation = "22222222-2222-4222-8222-222222222222";
const approval = "/api/inventory/bucket-approval";

/** Use the local fixture owner credential with normal browser request headers. */
function request(
  path: string,
  body?: string,
  origin = site,
  bearer = env.BERTH_BUCKET_ACCESS_TOKEN,
) {
  return new Request(site + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      origin,
      "sec-fetch-site": "same-origin",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  });
}

test("managed Pages sends retained reads and exact owner approvals with different fixed upstream credentials", async () => {
  const received: {
    path: string;
    token: string | null;
    origin: string | null;
  }[] = [];
  const fake: typeof fetch = async (url, init) => {
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "manual");
    assert.ok(init?.signal);
    const upstream = new Request(url, init);
    assert.equal(new URL(upstream.url).origin, service);
    received.push({
      path: new URL(upstream.url).pathname,
      token: upstream.headers.get("authorization"),
      origin: upstream.headers.get("origin"),
    });
    if (upstream.method === "GET") {
      return Response.json({ items: [], next: null });
    }
    assert.deepEqual(await upstream.json(), { plan });
    return Response.json({ kind: "approved", operation });
  };
  const history = await onRequest(
    { request: request("/api/history"), env },
    fake,
  );
  const approved = await onRequest(
    {
      request: request(approval, JSON.stringify({ plan })),
      env,
    },
    fake,
  );
  assert.equal(history.status, 200);
  assert.equal(approved.status, 200);
  assert.equal(approved.headers.get("cache-control"), "no-store");
  assert.deepEqual(await approved.json(), { kind: "approved", operation });
  assert.deepEqual(received, [
    {
      path: "/api/history",
      token: `Bearer ${env.BERTH_BUCKET_READ_UPSTREAM_TOKEN}`,
      origin: null,
    },
    {
      path: approval,
      token: `Bearer ${env.BERTH_BUCKET_ACTION_UPSTREAM_TOKEN}`,
      origin: service,
    },
  ]);
});

test("managed Pages refuses mismatched credentials, target injection, and unsigned origins without forwarding", async () => {
  const cases = [
    { request: request(approval), status: 405 },
    {
      request: request(
        approval,
        JSON.stringify({ plan }),
        "https://other.example",
      ),
      status: 403,
    },
    {
      request: request(
        approval,
        JSON.stringify({ plan }),
        site,
        env.BERTH_BUCKET_READ_UPSTREAM_TOKEN,
      ),
      status: 401,
    },
    {
      request: request(`${approval}?target=other`, JSON.stringify({ plan })),
      status: 400,
    },
    {
      request: request(approval, JSON.stringify({ plan, target: "other" })),
      status: 400,
    },
    { request: request(approval, JSON.stringify([{ plan }])), status: 400 },
    {
      request: request(approval, JSON.stringify({ plan: "wrong" })),
      status: 400,
    },
    {
      request: request(approval, JSON.stringify({ plan }) + " ".repeat(128)),
      status: 400,
    },
    {
      request: request("/api/inventory/bucket-review?name=Alpha&name=Beta"),
      status: 400,
    },
    { request: request("/api/inventory/unconfigured"), status: 404 },
    { request: request("/scheduled", JSON.stringify({ plan })), status: 404 },
    {
      request: request(approval, JSON.stringify({ plan })),
      status: 503,
      env: {
        ...env,
        BERTH_BUCKET_ACTION_UPSTREAM_TOKEN:
          env.BERTH_BUCKET_READ_UPSTREAM_TOKEN,
      },
    },
  ];
  let sends = 0;
  const unexpected: typeof fetch = async () => {
    sends++;
    return Response.json({ kind: "approved", operation });
  };
  for (const { request: input, status, env: bindings = env } of cases) {
    const response = await onRequest(
      { request: input, env: bindings },
      unexpected,
    );
    assert.equal(response.status, status, new URL(input.url).pathname);
  }
  assert.equal(sends, 0);
});

test("managed Pages validates exact action responses and sends only sanitized rejection results", async () => {
  const send = (upstream: Response) =>
    onRequest(
      {
        request: request(approval, JSON.stringify({ plan })),
        env,
      },
      async () => upstream,
    );
  const rejected = await send(
    Response.json(
      { error: "provider diagnostic", private: "test-only" },
      { status: 409 },
    ),
  );
  assert.equal(rejected.status, 409);
  assert.deepEqual(await rejected.json(), { kind: "rejected" });
  const malformed = await send(
    Response.json({ kind: "approved", operation, secret: "test-only" }),
  );
  assert.equal(malformed.status, 503);
  const blockedRedirect = await send(
    Response.redirect("https://other.example/redirect"),
  );
  assert.equal(blockedRedirect.status, 503);
  assert.equal(blockedRedirect.headers.has("location"), false);
});

test("an abandoned managed action cancels a stalled upstream response body", {
  timeout: 3000,
}, async () => {
  const entered = Promise.withResolvers<void>();
  const controller = new AbortController();
  let cancelled = false;
  const pending = onRequest(
    {
      request: new Request(request(approval, JSON.stringify({ plan })), {
        signal: controller.signal,
      }),
      env,
    },
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            entered.resolve();
            return new Promise(() => {});
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );
  await entered.promise;
  controller.abort();
  assert.equal((await pending).status, 503);
  assert.equal(cancelled, true);
});
