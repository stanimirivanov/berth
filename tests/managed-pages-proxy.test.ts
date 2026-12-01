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

test("managed Pages keeps the owner's allowance access on separately scoped service credentials", async () => {
  const allowanceOrigin =
    "https://fixture-allowance.compute.us-east-2.aws.neon.tech";
  const allowance = "/api/inventory/oci-storage";
  const submission = "/api/oci-allowance-evidence";
  const settings = {
    ...env,
    BERTH_HISTORY_ACCESS_TOKEN: "h".repeat(48),
    BERTH_OCI_STORAGE_NEON_ORIGIN: allowanceOrigin,
    BERTH_OCI_STORAGE_UPSTREAM_TOKEN: "s".repeat(48),
    BERTH_OCI_EVIDENCE_UPSTREAM_TOKEN: "e".repeat(48),
  };
  const saved = {
    attemptedAt: null,
    gap: null,
    reading: null,
    ownerEvidenceTarget: "ocid1.tenancy.oc1..fixture",
    ownerEvidenceServerTime: "2026-12-01T00:00:01.000Z",
  };
  const forwarded: string[] = [];
  const fake: typeof fetch = async (input, init) => {
    const upstream = new Request(input, init);
    const target = new URL(upstream.url);
    assert.equal(target.origin, allowanceOrigin);
    forwarded.push(target.pathname);
    if (target.pathname === allowance) {
      assert.equal(upstream.method, "GET");
      assert.equal(
        upstream.headers.get("authorization"),
        `Bearer ${settings.BERTH_OCI_STORAGE_UPSTREAM_TOKEN}`,
      );
      return Response.json(saved);
    }
    assert.equal(target.pathname, submission);
    assert.equal(upstream.method, "POST");
    assert.equal(
      upstream.headers.get("authorization"),
      `Bearer ${settings.BERTH_OCI_EVIDENCE_UPSTREAM_TOKEN}`,
    );
    return Response.json(
      { error: "scope-unverified", diagnostic: "test-only" },
      { status: 400 },
    );
  };
  const snapshot = await onRequest(
    { request: request(allowance), env: settings },
    fake,
  );
  assert.equal(snapshot.status, 200);
  assert.deepEqual(await snapshot.json(), saved);
  const submit = await onRequest(
    { request: request(submission, "{}"), env: settings },
    fake,
  );
  assert.equal(submit.status, 400);
  assert.deepEqual(await submit.json(), { error: "scope-unverified" });
  assert.deepEqual(forwarded, [allowance, submission]);
});

test("managed Pages keeps Retry sign-in on its own credential and fixed Neon handler", async () => {
  const path = "/api/retry/session";
  const retryOwner = `berth-retry-owner-v1.${"o".repeat(48)}`;
  /** Retry sign-in carries no JSON body. */
  const signIn = (key: string) =>
    new Request(site + path, {
      method: "POST",
      headers: { origin: site, authorization: `Bearer ${key}` },
    });
  const seen: string[] = [];
  const fake: typeof fetch = async (input, init) => {
    const upstream = new Request(input, init);
    assert.equal(upstream.url, service + path);
    assert.equal(upstream.method, "POST");
    assert.equal(upstream.body, null);
    seen.push(upstream.headers.get("authorization") ?? "");
    return Response.json({ test: "synthetic-retry-response" });
  };
  const denied = await onRequest(
    { request: signIn(env.BERTH_BUCKET_ACCESS_TOKEN), env },
    fake,
  );
  assert.equal(denied.status, 401);
  const accepted = await onRequest({ request: signIn(retryOwner), env }, fake);
  assert.equal(accepted.status, 200);
  assert.deepEqual(seen, [`Bearer ${retryOwner}`]);
});

test("managed Pages authorizes and projects deliberate refresh start and saved status", async () => {
  const path = "/api/inventory/bucket-name-refresh";
  const requestId = "deliberate-refresh";
  const mode = "diagnostic";
  let sends = 0;
  const send: typeof fetch = async (target, init) => {
    sends++;
    const upstream = new Request(target, init);
    assert.equal(
      upstream.headers.get("authorization"),
      `Bearer ${env.BERTH_BUCKET_ACTION_UPSTREAM_TOKEN}`,
    );
    if (upstream.method === "POST") {
      assert.equal(upstream.url, service + path);
      assert.equal(upstream.headers.get("origin"), service);
      assert.deepEqual(await upstream.json(), { requestId, mode });
      return Response.json({
        kind: "rejected",
        reason: "cleanup-reserve-active",
        private: "provider receipt",
      });
    }
    assert.equal(upstream.url, `${service}${path}?id=${plan}`);
    return Response.json({
      attempt: null,
      lastCompleteAt: null,
      diagnosticEligible: false,
      names: ["Private"],
    });
  };
  const body = JSON.stringify({ requestId, mode });
  const denied = await onRequest(
    {
      request: request(path, body, site, env.BERTH_BUCKET_READ_UPSTREAM_TOKEN),
      env,
    },
    send,
  );
  assert.equal(denied.status, 401);
  const unknownQuery = await onRequest(
    { request: request(`${path}?name=Foreign`), env },
    send,
  );
  assert.equal(unknownQuery.status, 400);
  const started = await onRequest({ request: request(path, body), env }, send);
  assert.equal(started.status, 200);
  assert.deepEqual(await started.json(), {
    kind: "rejected",
    reason: "cleanup-reserve-active",
  });
  const status = await onRequest(
    { request: request(`${path}?id=${plan}`), env },
    send,
  );
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), {
    attempt: null,
    lastCompleteAt: null,
    diagnosticEligible: false,
  });
  assert.equal(sends, 2);
});
