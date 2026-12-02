import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { onRequest } from "../ui/functions/api/setup.ts";
import {
  setupAccessBindings as auth,
  setupAssertion,
  setupDatabase,
  setupPublicKeys,
} from "./fixtures/setup.ts";

const site = "https://berth.example.test";

test("Setup denies signed-out reads and writes before checking the store", async () => {
  for (const method of ["GET", "PUT"]) {
    const request = new Request(`${site}/api/setup`, {
      method,
      headers: {
        origin: site,
        "cf-access-authenticated-user-email": auth.BERTH_SETUP_OWNER_EMAIL,
      },
    });
    const response = await onRequest({ request, env: auth }, setupPublicKeys);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  }
});

test("the verified owner can save and resume Setup through a reopened store", async () => {
  const migration = readFileSync("sql/setup-draft.sql", "utf8");
  const directory = mkdtempSync(join(tmpdir(), "berth-setup-test-"));
  const path = join(directory, "setup.sqlite");
  const headers = { "cf-access-jwt-assertion": setupAssertion() };
  try {
    const first = setupDatabase(path, migration);
    try {
      const env = { ...auth, BERTH_SETUP_DB: first.binding };
      const empty = await onRequest(
        {
          request: new Request(`${site}/api/setup`, { headers }),
          env,
        },
        setupPublicKeys,
      );
      assert.equal(empty.status, 200);
      assert.deepEqual(await empty.json(), { draft: null });
      for (let attempt = 0; attempt < 2; attempt++) {
        const saved = await onRequest(
          {
            request: new Request(`${site}/api/setup`, {
              method: "PUT",
              headers: {
                ...headers,
                origin: site,
                "content-type": "application/json",
              },
              body: JSON.stringify({ stage: "started" }),
            }),
            env,
          },
          setupPublicKeys,
        );
        assert.equal(saved.status, 200);
        assert.deepEqual(await saved.json(), { draft: { stage: "started" } });
      }
    } finally {
      first.db.close();
    }

    const reopened = setupDatabase(path);
    try {
      const restored = await onRequest(
        {
          request: new Request(`${site}/api/setup`, { headers }),
          env: { ...auth, BERTH_SETUP_DB: reopened.binding },
        },
        setupPublicKeys,
      );
      assert.equal(restored.status, 200);
      assert.deepEqual(await restored.json(), { draft: { stage: "started" } });
    } finally {
      reopened.db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Setup rejects forged, expired, wrong-application, and non-owner assertions", async () => {
  const valid = setupAssertion();
  const signatureStart = valid.lastIndexOf(".") + 1;
  const forged =
    valid.slice(0, signatureStart) +
    (valid[signatureStart] === "A" ? "B" : "A") +
    valid.slice(signatureStart + 1);
  for (const token of [
    forged,
    setupAssertion({ exp: Math.floor(Date.now() / 1000) - 1 }),
    setupAssertion({ nbf: Math.floor(Date.now() / 1000) + 3600 }),
    setupAssertion({ iss: "https://different.cloudflareaccess.com" }),
    setupAssertion({ aud: ["different-app"] }),
    setupAssertion({ email: "other@example.test" }),
    setupAssertion({ sub: "" }),
    setupAssertion({ type: "org" }),
  ]) {
    const response = await onRequest(
      {
        request: new Request(`${site}/api/setup`, {
          headers: { "cf-access-jwt-assertion": token },
        }),
        env: auth,
      },
      setupPublicKeys,
    );
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  }
});

test("Setup rejects a redirect from the Access signing-key endpoint", async () => {
  const { db, binding } = setupDatabase(
    ":memory:",
    readFileSync("sql/setup-draft.sql", "utf8"),
  );
  const request = new Request(`${site}/api/setup`, {
    headers: { "cf-access-jwt-assertion": setupAssertion() },
  });
  const requests: { url: string; redirect: RequestRedirect | undefined }[] = [];
  try {
    const response = await onRequest(
      { request, env: { ...auth, BERTH_SETUP_DB: binding } },
      async (target, options) => {
        requests.push({ url: String(target), redirect: options?.redirect });
        const keys = await setupPublicKeys(target);
        return new Response(keys.body, {
          status: 302,
          headers: { location: "https://redirect.example.test/access/certs" },
        });
      },
    );
    assert.deepEqual(requests, [
      {
        url: `${auth.BERTH_SETUP_ACCESS_ISSUER}/cdn-cgi/access/certs`,
        redirect: "manual",
      },
    ]);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "unavailable" });
  } finally {
    db.close();
  }
});

test("Setup accepts only a bounded same-origin checkpoint write", async () => {
  const { db, binding } = setupDatabase(
    ":memory:",
    readFileSync("sql/setup-draft.sql", "utf8"),
  );
  const env = { ...auth, BERTH_SETUP_DB: binding };
  const assertion = { "cf-access-jwt-assertion": setupAssertion() };
  const headers = { ...assertion, "content-type": "application/json" };
  try {
    for (const [extra, expected] of [
      [{ origin: "https://other.example.test" }, 403],
      [{}, 403],
      [{ origin: site, "sec-fetch-site": "cross-site" }, 403],
      [{ origin: site, "content-type": "text/plain" }, 415],
    ] as const) {
      const request = new Request(`${site}/api/setup`, {
        method: "PUT",
        headers: { ...headers, ...extra },
        body: JSON.stringify({ stage: "started" }),
      });
      assert.equal(
        (await onRequest({ request, env }, setupPublicKeys)).status,
        expected,
      );
    }

    for (const body of [
      "{",
      '{"stage":"connected"}',
      '{"stage":"started","credential":"synthetic"}',
      `${" ".repeat(128)}{"stage":"started"}`,
    ]) {
      const request = new Request(`${site}/api/setup`, {
        method: "PUT",
        headers: { ...headers, origin: site },
        body,
      });
      const response = await onRequest({ request, env }, setupPublicKeys);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "invalid-draft" });
    }

    const request = new Request(`${site}/api/setup`, { headers: assertion });
    const response = await onRequest({ request, env }, setupPublicKeys);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { draft: null });
  } finally {
    db.close();
  }
});
