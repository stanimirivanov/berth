import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { onRequest } from "../ui/functions/api/setup/oci.ts";
import {
  setupAccessBindings,
  setupAssertion,
  setupDatabase,
} from "./fixtures/setup.ts";
import { setupCredentialKey } from "./fixtures/setup-neon.ts";
import { ociFixture, setupOciProvider } from "./fixtures/setup-oci.ts";

/** Exercise the owner route with real SQLite and the signed OCI wire fixture. */
function openSetup() {
  const { db, binding } = setupDatabase(
    ":memory:",
    readFileSync("sql/setup-oci.sql", "utf8"),
  );
  const { pages } = ociFixture;
  const env = {
    ...setupAccessBindings,
    BERTH_SETUP_DB: binding,
    BERTH_SETUP_CREDENTIAL_KEY: setupCredentialKey(),
    BERTH_SETUP_PAGES_ACCOUNT_ID: pages.accountId,
    BERTH_SETUP_PAGES_ORIGIN: pages.origin,
  };
  const provider = setupOciProvider();
  return {
    db,
    provider,
    /** Send an authenticated JSON request and check every response for disclosure. */
    async request(method = "GET", body?: unknown) {
      const response = await onRequest(
        {
          request: new Request(`${pages.origin}/api/setup/oci`, {
            method,
            headers: {
              origin: pages.origin,
              "content-type": "application/json",
              "cf-access-jwt-assertion": setupAssertion(),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          env,
        },
        provider.fetch,
      );
      assert.equal(response.headers.get("cache-control"), "no-store");
      const text = await response.text();
      assert.equal(text.includes("PRIVATE KEY"), false);
      assert.equal(text.includes("private diagnostic"), false);
      return { status: response.status, body: JSON.parse(text) as unknown };
    },
  };
}

test("owner Setup discovers OCI through signed read-only requests and saves the compartment chosen by name", async () => {
  const { db, request, provider } = openSetup();
  const { initial, target, pages, otherCompartment } = ociFixture;
  const { compartment, ...scope } = target;
  try {
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "unconnected", pages },
    });
    assert.deepEqual(await request("POST", { credential: initial }), {
      status: 200,
      body: {
        state: "choose",
        pages,
        scope,
        compartments: [compartment, otherCompartment],
      },
    });
    const connected = {
      status: 200,
      body: { state: "connected", pages, target },
    };
    assert.deepEqual(
      await request("PUT", { compartmentId: compartment.id }),
      connected,
    );
    assert.deepEqual(await request(), connected);
    const paths = provider.requests.map((request) => new URL(request).pathname);
    assert.equal(
      paths.filter(
        (path) => path === `/20160918/compartments/${compartment.id}`,
      ).length,
      2,
    );
    assert.equal(
      paths.filter((path) => path === `/n/${target.namespace}/b`).length,
      2,
    );
  } finally {
    db.close();
  }
});

test("owner Setup preserves the saved OCI scope through expired keys and failed verification", async () => {
  const { db, request, provider } = openSetup();
  const { initial, replacement, pages, target } = ociFixture;
  try {
    assert.equal((await request("POST", { credential: initial })).status, 200);
    assert.deepEqual(
      await request("PUT", { compartmentId: "ocid1.compartment.oc1..unknown" }),
      {
        status: 422,
        body: { error: "target-inaccessible" },
      },
    );
    assert.ok(provider.requests.every((url) => !url.includes("..unknown")));
    assert.equal(
      (await request("PUT", { compartmentId: target.compartment.id })).status,
      200,
    );

    provider.revoked = true;
    const expired = {
      status: 200,
      body: {
        state: "reconnect",
        reason: "credential-rejected",
        pages,
        target,
      },
    };
    assert.deepEqual(await request(), expired);
    const previousReads = provider.requests.length;
    assert.deepEqual(
      await request("POST", {
        credential: {
          ...replacement,
          tenancyId: "ocid1.tenancy.oc1..different",
        },
      }),
      { status: 422, body: { error: "tenancy-inaccessible" } },
    );
    assert.equal(provider.requests.length, previousReads);

    provider.homeRegion = "eu-paris-1";
    assert.deepEqual(await request("POST", { credential: replacement }), {
      status: 422,
      body: { error: "home-region-mismatch" },
    });
    provider.homeRegion = target.region;
    provider.namespace = "differentnamespace";
    assert.deepEqual(await request("POST", { credential: replacement }), {
      status: 422,
      body: { error: "namespace-mismatch" },
    });
    provider.namespace = target.namespace;
    provider.compartmentAvailable = false;
    assert.deepEqual(await request("POST", { credential: replacement }), {
      status: 422,
      body: { error: "target-inaccessible" },
    });
    assert.deepEqual(await request(), expired);

    provider.compartmentAvailable = true;
    const verified = {
      status: 200,
      body: { state: "connected", pages, target },
    };
    assert.deepEqual(
      await request("POST", { credential: replacement }),
      verified,
    );
    assert.deepEqual(await request(), verified);
    assert.deepEqual(
      await request("PUT", { compartmentId: ociFixture.otherCompartment.id }),
      {
        status: 409,
        body: { error: "setup-changed" },
      },
    );
  } finally {
    db.close();
  }
});
