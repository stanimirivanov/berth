import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { onRequest } from "../ui/functions/api/setup/neon.ts";
import {
  setupAccessBindings,
  setupAssertion,
  setupDatabase,
} from "./fixtures/setup.ts";
import {
  neonFixture,
  setupCredentialKey,
  setupNeonProvider,
} from "./fixtures/setup-neon.ts";

const site = "https://berth.example.test";
const { initial: credential, project, branch, main } = neonFixture;

/** Serve Neon reads from one synthetic project through an authenticated Setup API. */
function openSetup() {
  const { db, binding } = setupDatabase(
    ":memory:",
    readFileSync("sql/setup-draft.sql", "utf8") +
      readFileSync("sql/setup-neon.sql", "utf8") +
      readFileSync("sql/setup-target.sql", "utf8"),
  );
  const env = {
    ...setupAccessBindings,
    BERTH_SETUP_DB: binding,
    BERTH_SETUP_CREDENTIAL_KEY: setupCredentialKey(),
  };
  const provider = setupNeonProvider();
  return {
    db,
    provider,
    /** Check every route response for caching and accidental credential disclosure. */
    async request(method = "GET", body?: unknown, search = "") {
      const response = await onRequest(
        {
          request: new Request(`${site}/api/setup/neon${search}`, {
            method,
            headers: {
              origin: site,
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
      const raw = await response.text();
      for (const secret of [
        credential,
        neonFixture.replacement,
        neonFixture.wrongProject,
        neonFixture.rejected,
      ]) {
        assert.ok(!raw.includes(secret));
      }
      return { status: response.status, body: JSON.parse(raw) as unknown };
    },
  };
}

test("owner Setup connects to Neon, saves a verified branch, and reads it again", async () => {
  const { db, request, provider } = openSetup();
  try {
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "unconnected" },
    });
    assert.deepEqual(await request("POST", { credential }), {
      status: 200,
      body: { state: "choose", projects: [project] },
    });
    assert.deepEqual(
      await request("GET", undefined, `?project=${project.id}`),
      {
        status: 200,
        body: { branches: [main, branch] },
      },
    );
    const saved = {
      status: 200,
      body: { state: "connected", target: { project, branch } },
    };
    assert.deepEqual(
      await request("PUT", { projectId: project.id, branchId: branch.id }),
      saved,
    );
    assert.deepEqual(await request(), saved);
    assert.deepEqual(
      provider.requests.map(({ path }) => path),
      [
        "/api/v2/projects?limit=100",
        `/api/v2/projects/${project.id}/branches?limit=100`,
        `/api/v2/projects/${project.id}/branches?limit=100&cursor=next%2Bpage%3D`,
        `/api/v2/projects/${project.id}`,
        `/api/v2/projects/${project.id}/branches/${branch.id}`,
        `/api/v2/projects/${project.id}`,
        `/api/v2/projects/${project.id}/branches/${branch.id}`,
      ],
    );
  } finally {
    db.close();
  }
});

test("owner Setup follows the project cursor before offering any projects", async () => {
  const { db, request, provider } = openSetup();
  provider.listProjects = (cursor) =>
    Response.json({
      applications: {},
      integrations: {},
      ...(cursor === null
        ? { projects: [project], pagination: { cursor: project.id } }
        : { projects: [neonFixture.otherProject] }),
    });
  try {
    assert.deepEqual(await request("POST", { credential }), {
      status: 200,
      body: { state: "choose", projects: [project, neonFixture.otherProject] },
    });
    assert.deepEqual(
      provider.requests.map(({ path }) => path),
      [
        "/api/v2/projects?limit=100",
        `/api/v2/projects?limit=100&cursor=${project.id}`,
      ],
    );
  } finally {
    db.close();
  }
});

test("owner Setup refuses incomplete or malformed project pagination", async () => {
  const { db, request, provider } = openSetup();
  try {
    for (const pagination of [null, {}, { next: "wrong-cursor-field" }]) {
      provider.listProjects = (cursor) =>
        cursor === null
          ? Response.json({
              projects: [project],
              pagination: { cursor: project.id },
            })
          : Response.json({ projects: [neonFixture.otherProject], pagination });
      assert.deepEqual(await request("POST", { credential }), {
        status: 503,
        body: { error: "unavailable" },
      });
    }
    provider.requests.length = 0;
    provider.listProjects = (cursor) =>
      Response.json({
        projects: [project],
        pagination: { cursor: String(Number(cursor) + 1) },
      });
    assert.deepEqual(await request("POST", { credential }), {
      status: 503,
      body: { error: "unavailable" },
    });
    assert.equal(provider.requests.length, 10);
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "unconnected" },
    });
  } finally {
    db.close();
  }
});

test("owner Setup asks for a project-scoped key when Neon requires an organization ID", async () => {
  const { db, request, provider } = openSetup();
  provider.listProjects = () =>
    Response.json(
      { message: "org_id is required", diagnostic: credential },
      { status: 400 },
    );
  try {
    assert.deepEqual(await request("POST", { credential }), {
      status: 422,
      body: { error: "organization-required" },
    });
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "unconnected" },
    });
    provider.listProjects = () =>
      Response.json({ message: "Some other request error" }, { status: 400 });
    assert.deepEqual(await request("POST", { credential }), {
      status: 503,
      body: { error: "unavailable" },
    });
  } finally {
    db.close();
  }
});

test("owner Setup retains its target through rejected keys and reconnects only to the same branch", async () => {
  const { db, request, provider } = openSetup();
  const selection = { projectId: project.id, branchId: branch.id };
  const saved = { project, branch };
  try {
    assert.deepEqual(
      await request("POST", { credential: neonFixture.rejected }),
      { status: 422, body: { error: "credential-rejected" } },
    );
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "unconnected" },
    });
    assert.equal((await request("POST", { credential })).status, 200);
    assert.equal((await request("PUT", selection)).status, 200);
    provider.revoked = true;
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "reconnect", target: saved },
    });
    provider.requests.length = 0;
    assert.deepEqual(
      await request("POST", { credential: neonFixture.wrongProject }),
      { status: 422, body: { error: "target-inaccessible" } },
    );
    assert.deepEqual(provider.requests, [
      {
        path: `/api/v2/projects/${project.id}`,
        credential: neonFixture.wrongProject,
      },
    ]);
    provider.branchAvailable = false;
    assert.deepEqual(
      await request("POST", { credential: neonFixture.replacement }),
      { status: 422, body: { error: "target-inaccessible" } },
    );
    provider.branchAvailable = true;
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "reconnect", target: saved },
    });
    provider.branchName = "Renamed trial branch";
    const restored = {
      status: 200,
      body: {
        state: "connected",
        target: { project, branch: { ...branch, name: provider.branchName } },
      },
    };
    assert.deepEqual(
      await request("POST", { credential: neonFixture.replacement }),
      restored,
    );
    assert.deepEqual(await request(), restored);
    assert.deepEqual(
      await request("PUT", { projectId: project.id, branchId: main.id }),
      { status: 409, body: { error: "setup-changed" } },
    );
  } finally {
    db.close();
  }
});

test("owner Setup refuses to save a branch verified with a concurrently replaced key", async () => {
  const { db, request, provider } = openSetup();
  const branchRequested = Promise.withResolvers<void>();
  const allowBranchResponse = Promise.withResolvers<void>();
  try {
    assert.equal((await request("POST", { credential })).status, 200);
    provider.pauseBranch = () => {
      branchRequested.resolve();
      return allowBranchResponse.promise;
    };
    const pending = request("PUT", {
      projectId: project.id,
      branchId: branch.id,
    });
    await Promise.race([
      branchRequested.promise,
      pending.then(() => {
        throw new Error("Save completed before the branch was verified");
      }),
    ]);
    try {
      assert.deepEqual(
        await request("POST", { credential: neonFixture.wrongProject }),
        {
          status: 200,
          body: { state: "choose", projects: [neonFixture.otherProject] },
        },
      );
    } finally {
      allowBranchResponse.resolve();
    }
    assert.deepEqual(await pending, {
      status: 409,
      body: { error: "setup-changed" },
    });
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "choose", projects: [neonFixture.otherProject] },
    });
  } finally {
    db.close();
  }
});

test("owner Setup keeps credential ciphertext separate and preserves the draft and target when it cannot decrypt", async () => {
  const { db, request } = openSetup();
  try {
    db.exec(
      "INSERT INTO berth_setup_draft (slot, stage) VALUES (1, 'started')",
    );
    assert.equal((await request("POST", { credential })).status, 200);
    assert.equal(
      (await request("PUT", { projectId: project.id, branchId: branch.id }))
        .status,
      200,
    );
    db.exec(readFileSync("sql/setup-neon.sql", "utf8"));
    const stored = db
      .prepare("SELECT ciphertext FROM berth_setup_neon_credential")
      .get();
    assert.equal(typeof stored?.ciphertext, "string");
    const bytes = Buffer.from(String(stored?.ciphertext), "base64");
    assert.ok(!bytes.includes(Buffer.from(credential)));
    assert.equal(
      db.prepare("SELECT stage FROM berth_setup_draft").get()?.stage,
      "started",
    );
    const first = bytes.readUInt8(0);
    bytes.writeUInt8(first ^ 1, 0);
    db.prepare("UPDATE berth_setup_neon_credential SET ciphertext = ?").run(
      bytes.toString("base64"),
    );
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "reconnect", target: { project, branch } },
    });
    assert.equal(
      (await request("POST", { credential: neonFixture.replacement })).status,
      200,
    );
  } finally {
    db.close();
  }
});

test("Neon Setup denies signed-out and cross-origin credential submissions before provider reads", async () => {
  const upstream: typeof fetch = async () => {
    throw new Error("Unexpected outbound request");
  };
  for (const [headers, expected] of [
    [{ origin: site }, 401],
    [
      {
        origin: "https://different.example.test",
        "cf-access-jwt-assertion": setupAssertion(),
      },
      403,
    ],
  ] as const) {
    const request = new Request(`${site}/api/setup/neon`, {
      method: "POST",
      headers,
      body: JSON.stringify({ credential }),
    });
    const response = await onRequest(
      { request, env: setupAccessBindings },
      upstream,
    );
    assert.equal(response.status, expected);
  }
});

test("owner Setup retains the verified Neon label after access to the renamed branch is lost", async () => {
  const { db, request, provider } = openSetup();
  try {
    assert.equal((await request("POST", { credential })).status, 200);
    assert.equal(
      (await request("PUT", { projectId: project.id, branchId: branch.id }))
        .status,
      200,
    );
    provider.branchName = "Renamed trial branch";
    const target = {
      project,
      branch: { ...branch, name: "Renamed trial branch" },
    };
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "connected", target },
    });
    provider.revoked = true;
    assert.deepEqual(await request(), {
      status: 200,
      body: { state: "reconnect", target },
    });
  } finally {
    db.close();
  }
});
