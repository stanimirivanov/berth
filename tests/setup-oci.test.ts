import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setupOciVerificationPath } from "../contracts/setup-oci-verification.ts";
import type { OciSetup, OciSetupDraft } from "../ui/contracts/setup-oci.ts";
import { onRequest } from "../ui/functions/api/setup/oci.ts";
import {
  setupAccessBindings,
  setupAssertion,
  setupDatabase,
} from "./fixtures/setup.ts";
import { setupCredentialKey } from "./fixtures/setup-neon.ts";
import {
  ociFixture,
  setupOciLedger,
  setupOciProvider,
} from "./fixtures/setup-oci.ts";

/** Exercise the owner route with real SQLite and the signed OCI wire fixture. */
function openSetup() {
  const { db, binding } = setupDatabase(
    ":memory:",
    readFileSync("sql/setup-oci.sql", "utf8") +
      readFileSync("sql/setup-oci-verification.sql", "utf8") +
      readFileSync("sql/setup-target.sql", "utf8"),
  );
  const { pages } = ociFixture;
  const env: Parameters<typeof onRequest>[0]["env"] = {
    ...setupAccessBindings,
    BERTH_SETUP_DB: binding,
    BERTH_SETUP_CREDENTIAL_KEY: setupCredentialKey(),
    BERTH_SETUP_PAGES_ACCOUNT_ID: pages.accountId,
    BERTH_SETUP_PAGES_ORIGIN: pages.origin,
    BERTH_SETUP_TARGET_ORIGIN: "https://managed.compute.example.neon.tech",
    BERTH_SETUP_TARGET_TOKEN: "t".repeat(40),
  };
  const provider = setupOciProvider();
  const ledger = setupOciLedger();
  return {
    db,
    env,
    provider,
    ledger,
    /** Send an authenticated JSON request and check every response for disclosure. */
    async request(
      method = "GET",
      body?: unknown,
      search = "",
      origin = pages.origin,
    ) {
      const response = await onRequest(
        {
          request: new Request(`${origin}/api/setup/oci${search}`, {
            method,
            headers: {
              origin,
              "content-type": "application/json",
              "cf-access-jwt-assertion": setupAssertion(),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          env,
        },
        (input, options) =>
          new URL(String(input)).pathname === setupOciVerificationPath
            ? ledger.fetch(input, options)
            : provider.fetch(input, options),
      );
      assert.equal(response.headers.get("cache-control"), "no-store");
      if (method === "GET" && response.ok)
        assert.equal(response.headers.get("x-berth-oci-setup"), "held-v1");
      const text = await response.text();
      assert.equal(text.includes("PRIVATE KEY"), false);
      assert.equal(text.includes("private diagnostic"), false);
      return { status: response.status, body: JSON.parse(text) as unknown };
    },
  };
}

type OciFixture = ReturnType<typeof openSetup>;

/** Model the private owner procedure on the test ledger after Pages has saved an opaque draft. */
async function prepare(
  { request, ledger }: OciFixture,
  intent: OciSetupDraft["intent"] = "first-selection",
  credential = ociFixture.initial,
) {
  const { status, body } = await request("POST", {
    action: "draft",
    intent,
    ...(intent === "saved-target" ? {} : { credential }),
  });
  assert.equal(status, 200);
  const draft = (body as OciSetup).draft;
  assert.ok(draft);
  assert.equal(draft.window, null);
  const window = ledger.authorize(draft);
  return {
    draft,
    window,
    act: (action: string, detail?: object) =>
      request("POST", {
        action,
        candidate: draft.candidate,
        window: window.id,
        attempt: window.attempt,
        ...detail,
      }),
  };
}

/** Activate the first verified selection while exercising the real signed provider transport. */
async function connect(app: OciFixture) {
  const { act, window } = await prepare(app);
  assert.equal((await act("discover")).status, 200);
  assert.equal(
    (await act("verify", { compartment: ociFixture.target.compartment.id }))
      .status,
    200,
  );
  app.ledger.reopen(window);
  assert.equal((await act("activate")).status, 200);
}

test("owner Setup discovers OCI through signed read-only requests and saves the compartment chosen by name", async () => {
  const app = openSetup();
  const { db, request, provider, ledger } = app;
  const { target } = ociFixture;
  try {
    assert.equal((await request()).status, 200);
    const { act, window } = await prepare(app);
    assert.deepEqual(provider.requests, []);
    const duplicate = await Promise.all([act("discover"), act("discover")]);
    assert.ok(duplicate.every(({ status }) => status === 200));
    assert.deepEqual(ledger.dispatches, ["discovery-namespace"]);
    assert.equal(
      (await act("search", { name: target.compartment.name })).status,
      200,
    );
    assert.equal(
      (await act("search", { name: target.compartment.name })).status,
      200,
    );
    ledger.loseFinalRecord = true;
    const lost = await act("verify", { compartment: target.compartment.id });
    assert.equal(lost.status, 503);
    const staged = (await request()).body as OciSetup;
    assert.equal(staged.target, null);
    assert.deepEqual(staged.draft?.verifiedTarget, target);
    assert.equal(
      (await act("verify", { compartment: target.compartment.id })).status,
      200,
    );
    assert.equal((await act("activate")).status, 409);
    ledger.reopen(window);
    const committed = await act("activate");
    assert.equal(committed.status, 200);
    assert.deepEqual((await act("activate")).body, committed.body);
    assert.deepEqual((committed.body as OciSetup).target, target);
    assert.equal((committed.body as OciSetup).lastVerified, window.verifiedAt);
    assert.deepEqual(ledger.dispatches, [
      "discovery-namespace",
      "search-namespace",
      "verify-namespace",
      "verify-buckets",
    ]);
    assert.deepEqual(
      provider.requests
        .filter((url) => new URL(url).hostname.startsWith("objectstorage"))
        .map((url) => new URL(url).pathname),
      ["/n", "/n", "/n", `/n/${target.namespace}/b`],
    );
  } finally {
    db.close();
  }
});

test("owner Setup reports unavailable credential storage while retaining the saved OCI target", async () => {
  const app = openSetup();
  const { db, env, request, provider } = app;
  try {
    await connect(app);
    const sends = provider.requests.length;
    delete env.BERTH_SETUP_CREDENTIAL_KEY;
    const status = (await request()).body as OciSetup;
    assert.equal(status.reason, "custody-unavailable");
    assert.deepEqual(status.target, ociFixture.target);
    assert.ok(status.lastVerified);
    assert.equal(
      (await request("POST", { action: "draft", intent: "saved-target" }))
        .status,
      503,
    );
    assert.equal(provider.requests.length, sends);
  } finally {
    db.close();
  }
});

test("owner Setup keeps its first OCI choices and verifies an exact name beyond the list bound", async () => {
  const app = openSetup();
  const { db, request, provider } = app;
  const { compartment } = ociFixture.target;
  provider.largeCompartmentList = true;
  try {
    const { act } = await prepare(app);
    const found = (await act("discover")).body as OciSetup;
    const listReads = () =>
      provider.requests
        .map((url) => new URL(url))
        .filter((url) => url.pathname === "/20160918/compartments");
    assert.equal(listReads().length, 10);
    assert.equal(found.draft?.moreCompartments, true);
    assert.equal(
      (await request("GET", undefined, "?name=../invalid")).status,
      400,
    );
    const choice = (await act("search", { name: compartment.name }))
      .body as OciSetup;
    assert.deepEqual(choice.draft?.compartments, [compartment]);
    const replay = (await act("search", { name: "Different-Name" }))
      .body as OciSetup;
    assert.deepEqual(replay.draft?.compartments, [compartment]);
    assert.deepEqual(
      listReads()
        .slice(10)
        .map((url) => url.searchParams.get("name")),
      [compartment.name],
    );
  } finally {
    db.close();
  }
});

test("owner Setup preserves the saved OCI scope through expired keys and failed verification", async () => {
  const app = openSetup();
  const { db, request, provider, ledger } = app;
  try {
    await connect(app);
    const runtimeRevision = ledger.revision();
    provider.revoked = true;
    const active = (await request()).body as OciSetup;
    const { act } = await prepare(app, "saved-target");
    const denied = (await act("verify")).body as OciSetup;
    assert.equal(denied.reason, "credential-rejected");
    assert.equal(denied.draft?.window?.state, "sealed");
    assert.equal(denied.lastVerified, active.lastVerified);
    const rotation = await prepare(app, "rotate-key", ociFixture.replacement);
    assert.equal((await rotation.act("verify")).status, 200);
    assert.equal((await request()).status, 200);
    assert.equal(
      ((await request()).body as OciSetup).lastVerified,
      active.lastVerified,
    );
    ledger.reopen(rotation.window);
    assert.equal((await rotation.act("activate")).status, 200);
    assert.equal(
      ((await request()).body as OciSetup).lastVerified,
      rotation.window.verifiedAt,
    );
    assert.equal(ledger.revision(), runtimeRevision);
    const saved = await prepare(app, "saved-target");
    assert.equal(
      saved.draft.credentialVersion,
      rotation.draft.credentialVersion,
    );
    assert.equal((await saved.act("verify")).status, 200);
    assert.equal(
      ((await request()).body as OciSetup).lastVerified,
      saved.window.verifiedAt,
    );
    assert.equal(ledger.revision(), runtimeRevision);
    assert.equal(
      provider.fingerprints
        .slice(-2)
        .every((key) => key === ociFixture.replacement.fingerprint),
      true,
    );
  } finally {
    db.close();
  }
});

test("owner OCI status and drafts stay provider-free until an exact held window exists", async () => {
  const app = openSetup();
  const { db, request, provider, ledger } = app;
  try {
    ledger.bound = false;
    assert.equal(((await request()).body as OciSetup).managed, "unavailable");
    const { act, draft } = await prepare(app);
    assert.equal((await act("discover")).status, 503);
    ledger.bound = true;
    const unheld = await request("POST", {
      action: "discover",
      candidate: draft.candidate,
      window: crypto.randomUUID(),
      attempt: crypto.randomUUID(),
    });
    assert.equal(unheld.status, 409);

    ledger.authorize(draft, { credentialVersion: crypto.randomUUID() });
    assert.equal((await act("discover")).status, 409);
    const window = ledger.authorize(draft);
    const command = {
      action: "discover",
      candidate: draft.candidate,
      window: window.id,
      attempt: window.attempt,
    };
    for (const host of [
      "https://preview.example.test",
      "https://alternate.example.test",
    ]) {
      assert.equal((await request("GET", undefined, "", host)).status, 403);
      assert.equal((await request("POST", command, "", host)).status, 403);
    }
    assert.equal(
      (await request("PUT", { compartment: ociFixture.target.compartment }))
        .status,
      405,
    );
    assert.deepEqual(provider.requests, []);
  } finally {
    db.close();
  }
});

test("owner OCI status refuses stale legacy custody when a pinned bridge becomes unavailable", async () => {
  const { db, request, provider, ledger, env } = openSetup();
  try {
    db.prepare(
      "INSERT INTO berth_setup_oci_target (slot, target) VALUES (1, ?)",
    ).run(JSON.stringify(ociFixture.target));
    const legacy = (await request()).body as OciSetup;
    assert.deepEqual(legacy.target, ociFixture.target);
    assert.equal(legacy.lastVerified, null);
    ledger.bound = false;
    const unavailable = (await request()).body as OciSetup;
    assert.equal(unavailable.managed, "unavailable");
    assert.equal(unavailable.target, null);
    ledger.bound = true;
    db.exec(
      "UPDATE berth_setup_target_authority SET authority = 'different-authority'",
    );
    assert.equal(((await request()).body as OciSetup).target, null);
    delete env.BERTH_SETUP_TARGET_ORIGIN;
    delete env.BERTH_SETUP_TARGET_TOKEN;
    assert.equal(((await request()).body as OciSetup).target, null);
    assert.deepEqual(provider.requests, []);
  } finally {
    db.close();
  }
});

test("a delayed committed permit reply cannot start OCI or release its possible-send accounting", async () => {
  const app = openSetup();
  const { db, ledger, provider } = app;
  try {
    const { act } = await prepare(app);
    ledger.claimDelay = 20;
    ledger.remainingMs = 5;
    const { body } = await act("discover");
    assert.equal(
      (body as OciSetup).draft?.window?.reads["discovery-namespace"],
      "unknown",
    );
    assert.equal((body as OciSetup).draft?.window?.state, "sealed");
    assert.equal((await act("discover")).status, 200);
    assert.deepEqual(ledger.dispatches, ["discovery-namespace"]);
    assert.deepEqual(provider.requests, []);
  } finally {
    db.close();
  }
});

test("the held deadline aborts an in-flight OCI read and preserves its unknown debit", async () => {
  const app = openSetup();
  const { db, ledger, provider } = app;
  try {
    const { act } = await prepare(app);
    ledger.remainingMs = 150;
    provider.stallNamespace = true;
    const { body } = await act("discover");
    assert.equal(provider.abortedNamespace, true);
    assert.equal(
      (body as OciSetup).draft?.window?.reads["discovery-namespace"],
      "unknown",
    );
    assert.equal((body as OciSetup).draft?.window?.state, "sealed");
    assert.equal((await act("discover")).status, 200);
    assert.equal(provider.requests.length, 1);
  } finally {
    db.close();
  }
});
