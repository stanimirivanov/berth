import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { onRequest } from "../ui/functions/api/inventory/oci-storage.ts";
import { onRequest as writeEvidence } from "../ui/functions/api/oci-allowance-evidence.ts";

const site = "https://berth.example";
const path = "/api/inventory/oci-storage";
const browser = "b".repeat(40);
const service = "s".repeat(40);
const env = {
  BERTH_HISTORY_SITE_ORIGIN: site,
  BERTH_HISTORY_ACCESS_TOKEN: browser,
  BERTH_HISTORY_UPSTREAM_TOKEN: "h".repeat(40),
  BERTH_INVENTORY_UPSTREAM_TOKEN: "i".repeat(40),
  BERTH_OCI_STORAGE_UPSTREAM_TOKEN: service,
  BERTH_OCI_STORAGE_NEON_ORIGIN:
    "https://berthocistorage200.compute.aws.neon.tech",
};
const snapshot = { attemptedAt: null, gap: null, reading: null };

test("the allowance route forwards one protected saved read to its scoped upstream", async () => {
  const result = await onRequest(
    {
      request: new Request(site + path, {
        headers: { authorization: `Bearer ${browser}` },
      }),
      env,
    },
    async (input, init) => {
      assert.equal(String(input), env.BERTH_OCI_STORAGE_NEON_ORIGIN + path);
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        `Bearer ${service}`,
      );
      assert.equal(init?.method, "GET");
      return Response.json({ ...snapshot, internal: "must remain private" });
    },
  );
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), snapshot);
});

test("the allowance route refuses cross-site, wrong-token, and noncanonical reads before calling the upstream", async () => {
  const check = (url: string, headers: HeadersInit, method = "GET") =>
    onRequest(
      { request: new Request(url, { headers, method }), env },
      async () => {
        assert.fail("Rejected request reached upstream");
      },
    );
  const authorized = { authorization: `Bearer ${browser}` };
  assert.equal((await check(site + path, {})).status, 401);
  assert.equal(
    (
      await check(site + path, {
        ...authorized,
        origin: "https://elsewhere.test",
      })
    ).status,
    403,
  );
  assert.equal((await check(`${site}${path}?limit=2`, authorized)).status, 400);
  assert.equal((await check(site + path, authorized, "POST")).status, 405);
});

test("only the action owner bearer can submit bounded evidence from the configured site", async () => {
  const actionBrowser = "w".repeat(40);
  const actionService = "e".repeat(40);
  const actionPath = "/api/oci-allowance-evidence";
  const routes = JSON.parse(await readFile("ui/public/_routes.json", "utf8"));
  assert.equal(
    routes.include.filter((value: string) =>
      value.includes("allowance-evidence"),
    )[0],
    actionPath,
  );
  const actionEnv = {
    ...env,
    BERTH_OCI_EVIDENCE_ACCESS_TOKEN: actionBrowser,
    BERTH_OCI_EVIDENCE_UPSTREAM_TOKEN: actionService,
  };
  const request = (access = actionBrowser, origin = site, body = "{}") =>
    new Request(site + actionPath, {
      method: "POST",
      headers: {
        authorization: `Bearer ${access}`,
        origin,
        "content-type": "application/json",
      },
      body,
    });
  const rejectUpstream = async () =>
    assert.fail("Rejected owner evidence reached Neon");
  assert.equal(
    (
      await writeEvidence(
        { request: request(browser), env: actionEnv },
        rejectUpstream,
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await writeEvidence(
        {
          request: request(actionBrowser, "https://elsewhere.test"),
          env: actionEnv,
        },
        rejectUpstream,
      )
    ).status,
    403,
  );
  assert.equal(
    (await writeEvidence({ request: request(), env }, rejectUpstream)).status,
    503,
  );
  assert.equal(
    (
      await writeEvidence(
        {
          request: request(
            actionBrowser,
            site,
            JSON.stringify("x".repeat(2048)),
          ),
          env: actionEnv,
        },
        rejectUpstream,
      )
    ).status,
    400,
  );
  const response = await writeEvidence(
    { request: request(), env: actionEnv },
    async (input, init) => {
      assert.equal(
        String(input),
        env.BERTH_OCI_STORAGE_NEON_ORIGIN + actionPath,
      );
      assert.deepEqual(await new Response(init?.body).json(), {});
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        `Bearer ${actionService}`,
      );
      assert.equal(new Headers(init?.headers).has("origin"), false);
      return Response.json(
        { error: "scope-unverified", private: "discard" },
        { status: 400 },
      );
    },
  );
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "scope-unverified" });
  const allowance = (access: string) =>
    onRequest(
      {
        request: new Request(site + path, {
          headers: { authorization: `Bearer ${access}` },
        }),
        env: actionEnv,
      },
      async () =>
        Response.json({
          ...snapshot,
          ownerEvidenceTarget: "ocid1.tenancy.oc1..fixture",
          ownerEvidenceServerTime: "2026-12-01T00:00:01.000Z",
        }),
    );
  assert.deepEqual(await (await allowance(browser)).json(), snapshot);
  assert.deepEqual(await (await allowance(actionBrowser)).json(), {
    ...snapshot,
    ownerEvidenceTarget: "ocid1.tenancy.oc1..fixture",
    ownerEvidenceServerTime: "2026-12-01T00:00:01.000Z",
  });
});
