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
    readFileSync("sql/setup-oci.sql", "utf8") +
      readFileSync("sql/setup-target.sql", "utf8"),
  );
  const { pages } = ociFixture;
  const env: Parameters<typeof onRequest>[0]["env"] = {
    ...setupAccessBindings,
    BERTH_SETUP_DB: binding,
    BERTH_SETUP_CREDENTIAL_KEY: setupCredentialKey(),
    BERTH_SETUP_PAGES_ACCOUNT_ID: pages.accountId,
    BERTH_SETUP_PAGES_ORIGIN: pages.origin,
  };
  const provider = setupOciProvider();
  return {
    db,
    env,
    provider,
    /** Send an authenticated JSON request and check every response for disclosure. */
    async request(method = "GET", body?: unknown, search = "") {
      const response = await onRequest(
        {
          request: new Request(`${pages.origin}/api/setup/oci${search}`, {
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
        moreCompartments: false,
      },
    });
    const connected = {
      status: 200,
      body: { state: "connected", pages, target },
    };
    assert.deepEqual(await request("PUT", { compartment }), connected);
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

test("owner Setup reports unavailable credential storage while retaining the saved OCI target", async () => {
  const { db, env, request, provider } = openSetup();
  const { initial, pages, target } = ociFixture;
  const originalKey = env.BERTH_SETUP_CREDENTIAL_KEY;
  assert.ok(originalKey);
  try {
    assert.equal((await request("POST", { credential: initial })).status, 200);
    assert.equal(
      (await request("PUT", { compartment: target.compartment })).status,
      200,
    );
    const previousReads = provider.requests.length;
    delete env.BERTH_SETUP_CREDENTIAL_KEY;
    const unavailable = {
      status: 200,
      body: {
        state: "unavailable",
        reason: "custody-unavailable",
        pages,
        target,
      },
    };
    assert.deepEqual(await request(), unavailable);
    env.BERTH_SETUP_CREDENTIAL_KEY = "malformed";
    assert.deepEqual(await request(), unavailable);
    assert.deepEqual(await request("POST", { credential: initial }), {
      status: 503,
      body: { error: "custody-unavailable" },
    });

    env.BERTH_SETUP_CREDENTIAL_KEY = setupCredentialKey();
    assert.deepEqual(await request(), {
      status: 200,
      body: {
        state: "reconnect",
        reason: "credential-unavailable",
        pages,
        target,
      },
    });
    assert.equal(provider.requests.length, previousReads);

    env.BERTH_SETUP_CREDENTIAL_KEY = originalKey;
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "connected", pages, target },
    });
  } finally {
    db.close();
  }
});

test("owner Setup keeps its first OCI choices and verifies an exact name beyond the list bound", async () => {
  const { db, request, provider } = openSetup();
  const { initial, pages, target, otherCompartment } = ociFixture;
  const { compartment, ...scope } = target;
  provider.largeCompartmentList = true;
  try {
    assert.deepEqual(await request("POST", { credential: initial }), {
      status: 200,
      body: {
        state: "choose",
        pages,
        scope,
        compartments: [otherCompartment],
        moreCompartments: true,
      },
    });
    const listReads = () =>
      provider.requests
        .map((request) => new URL(request))
        .filter((url) => url.pathname === "/20160918/compartments");
    assert.equal(listReads().length, 10);
    assert.deepEqual(await request("GET", undefined, "?name=../invalid"), {
      status: 400,
      body: { error: "invalid-request" },
    });
    assert.equal(listReads().length, 10);
    const exactName = new URLSearchParams({ name: compartment.name });
    assert.deepEqual(await request("GET", undefined, `?${exactName}`), {
      status: 200,
      body: {
        state: "choose",
        pages,
        scope,
        compartments: [compartment],
        moreCompartments: false,
      },
    });
    assert.deepEqual(
      await request("PUT", {
        compartment: { id: compartment.id, name: otherCompartment.name },
      }),
      { status: 422, body: { error: "target-inaccessible" } },
    );
    assert.ok(provider.requests.every((url) => !url.includes(compartment.id)));
    assert.deepEqual(await request("PUT", { compartment }), {
      status: 200,
      body: { state: "connected", pages, target },
    });
    assert.deepEqual(
      listReads()
        .slice(10)
        .map((url) => url.searchParams.get("name")),
      [compartment.name, otherCompartment.name, compartment.name],
    );
  } finally {
    db.close();
  }
});

test("owner Setup preserves the saved OCI scope through expired keys and failed verification", async () => {
  const { db, request, provider } = openSetup();
  const { initial, replacement, pages, target } = ociFixture;
  const expectedTarget = {
    tenancyId: target.tenancy.id,
    region: target.region,
    namespace: target.namespace,
    compartmentId: target.compartment.id,
  };
  try {
    assert.equal((await request("POST", { credential: initial })).status, 200);
    assert.deepEqual(
      await request("PUT", {
        compartment: {
          id: "ocid1.compartment.oc1..unknown",
          name: target.compartment.name,
        },
      }),
      {
        status: 422,
        body: { error: "target-inaccessible" },
      },
    );
    assert.ok(provider.requests.every((url) => !url.includes("..unknown")));
    assert.equal(
      (await request("PUT", { compartment: target.compartment })).status,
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
        expectedTarget,
      }),
      { status: 422, body: { error: "tenancy-inaccessible" } },
    );
    assert.equal(provider.requests.length, previousReads);

    provider.homeRegion = "eu-paris-1";
    assert.deepEqual(
      await request("POST", { credential: replacement, expectedTarget }),
      {
        status: 422,
        body: { error: "home-region-mismatch" },
      },
    );
    provider.homeRegion = target.region;
    provider.namespace = "differentnamespace";
    assert.deepEqual(
      await request("POST", { credential: replacement, expectedTarget }),
      {
        status: 422,
        body: { error: "namespace-mismatch" },
      },
    );
    provider.namespace = target.namespace;
    provider.compartmentAvailable = false;
    assert.deepEqual(
      await request("POST", { credential: replacement, expectedTarget }),
      {
        status: 422,
        body: { error: "target-inaccessible" },
      },
    );
    assert.deepEqual(await request(), expired);

    provider.compartmentAvailable = true;
    const verified = {
      status: 200,
      body: { state: "connected", pages, target },
    };
    assert.deepEqual(
      await request("POST", { credential: replacement, expectedTarget }),
      verified,
    );
    assert.deepEqual(await request(), verified);
    assert.deepEqual(
      await request("PUT", { compartment: ociFixture.otherCompartment }),
      {
        status: 409,
        body: { error: "setup-changed" },
      },
    );
  } finally {
    db.close();
  }
});
