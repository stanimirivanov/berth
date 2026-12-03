import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  cloudflareOwnerDeployments,
  wranglerDeploymentId,
} from "../scripts/deploy-owner-release.mjs";
import {
  ownerReleaseRevision,
  stageOwnerMaintenance,
} from "../scripts/package-owner-release.mjs";
import {
  checkOwnerDeployment,
  rollOutOwnerRelease,
} from "../scripts/rollout-owner-release.mjs";

const previous = {
  id: "00000000-0000-4000-8000-000000000001",
  revision: "a".repeat(40),
  kind: /** @type {const} */ ("release"),
};
const candidate = {
  id: "00000000-0000-4000-8000-000000000002",
  revision: "b".repeat(40),
  kind: /** @type {const} */ ("release"),
};

const site = "https://owner.example.invalid";
const issuer = "https://team.cloudflareaccess.com";
const cookie = "synthetic-owner-session";
const ownerHtml = (/** @type {string} */ revision) =>
  `<meta name="berth-owner-revision" content="${revision}"><berth-app></berth-app><script src="main-ABC12345.js" type="module"></script>`;

const legacyAliases = [
  "https://owner-fixture.pages.dev",
  "https://preview.owner-fixture.pages.dev",
  "https://abc123.owner-fixture.pages.dev",
  "https://alternate.example.invalid",
];

/** Load the packaged maintenance response used by Direct Upload and rollback. */
async function loadMaintenanceWorker(
  /** @type {import("node:test").TestContext} */ t,
) {
  const root = mkdtempSync(join(tmpdir(), "berth-owner-maintenance-fixture-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  stageOwnerMaintenance(root);
  const browser = join(root, "browser");
  assert.deepEqual(readdirSync(browser), ["_worker.js"]);
  const { default: worker } = await import(join(browser, "_worker.js"));
  return /** @type {{fetch: (request: Request) => Response}} */ (worker);
}

/** Connect provider reads, owner requests and rollback to the same deployment state. */
function pagesFixture(
  /** @type {import("node:test").TestContext} */ t,
  requireHeldOci = false,
  /** @type {Awaited<ReturnType<typeof loadMaintenanceWorker>> | undefined} */ maintenanceWorker = undefined,
) {
  const accountId = "1".repeat(32);
  const databaseId = "00000000-0000-4000-8000-000000000003";
  const project = "owner-fixture";
  const readOnlyProject = "history-fixture";
  const token = "synthetic-management-token";
  const projectsPath = `/client/v4/accounts/${accountId}/pages/projects`;
  const ownerPath = `${projectsPath}/${project}`;
  const readOnlyPath = `${projectsPath}/${readOnlyProject}`;
  const readOnly = {
    id: "00000000-0000-4000-8000-000000000004",
    revision: "c".repeat(40),
    kind: /** @type {const} */ ("release"),
  };
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(readFileSync("sql/setup-draft.sql", "utf8"));
  database.exec(
    "INSERT INTO berth_setup_draft (slot, stage) VALUES (1, 'started')",
  );
  const draft = database.prepare(
    "SELECT slot, stage FROM berth_setup_draft ORDER BY slot",
  );
  const state = {
    active:
      /** @type {import("../scripts/rollout-owner-release.mjs").ProductionDeployment | null} */ (
        previous
      ),
    readOnly,
    boundDatabase: databaseId,
    boundAccount: accountId,
    boundOrigin: site,
    upload:
      /** @type {import("../scripts/rollout-owner-release.mjs").CandidateDeployment | null} */ (
        null
      ),
    latest: /** @type {object | undefined} */ (undefined),
    stage: "active",
    stageName: "deploy",
    failCandidate: false,
    failOci: false,
    activate: true,
    deniedOrigins: new Set(/** @type {string[]} */ ([])),
  };
  /** @type {Map<string, import("../scripts/rollout-owner-release.mjs").ProductionDeployment>} */
  const deployments = new Map([[previous.id, previous]]);
  /** @type {string[]} */
  const writes = [];
  /** @type {string[]} */
  const probes = [];
  /** @type {import("../scripts/rollout-owner-release.mjs").RolloutEvidence[]} */
  const evidence = [];
  /** @type {string[]} */
  const legacyDispatches = [];

  /** Model Pages' response for an observed or newly uploaded deployment. */
  function deployed(
    /** @type {import("../scripts/rollout-owner-release.mjs").ProductionDeployment & {attempt?: string}} */ deployment,
    environment = "production",
    status = "success",
    name = "deploy",
  ) {
    return {
      id: deployment.id,
      project_name: project,
      environment,
      latest_stage: { status, name },
      deployment_trigger: {
        metadata: {
          branch: "main",
          commit_hash: deployment.revision,
          commit_message:
            `Berth owner ${deployment.kind}` +
            (deployment.attempt ? ` (${deployment.attempt})` : ""),
          commit_dirty: false,
        },
      },
    };
  }

  /** @type {typeof fetch} */
  const provider = async (target, options) => {
    const url = new URL(String(target));
    assert.equal(url.origin, "https://api.cloudflare.com");
    assert.equal(options?.redirect, "error");
    assert.equal(
      new Headers(options?.headers).get("authorization"),
      `Bearer ${token}`,
    );
    const { pathname } = url;
    const upload = state.upload;
    const staged =
      upload && deployed(upload, "production", state.stage, state.stageName);
    const canonical = state.active && deployed(state.active);
    const reply = (/** @type {object} */ result) =>
      Response.json({ success: true, result });
    if (options?.method === "POST") {
      writes.push(pathname);
      const deploymentId = pathname.split("/").at(-2) ?? "";
      assert.equal(
        pathname,
        `${ownerPath}/deployments/${deploymentId}/rollback`,
      );
      const restored = deployments.get(deploymentId);
      assert.ok(restored);
      state.active = restored;
      return reply({ id: restored.id });
    }
    assert.equal(options?.method, "GET");
    if (pathname === readOnlyPath) {
      return reply({
        name: readOnlyProject,
        canonical_deployment: deployed(state.readOnly),
      });
    }
    if (pathname === ownerPath) {
      return reply({
        name: project,
        source: null,
        production_branch: "main",
        domains: [new URL(site).hostname],
        deployment_configs: {
          production: {
            compatibility_date: "2024-11-11",
            fail_open: false,
            d1_databases: { BERTH_SETUP_DB: { id: state.boundDatabase } },
            env_vars: {
              BERTH_SETUP_PAGES_ACCOUNT_ID: {
                type: "plain_text",
                value: state.boundAccount,
              },
              BERTH_SETUP_PAGES_ORIGIN: {
                type: "plain_text",
                value: state.boundOrigin,
              },
            },
          },
        },
        canonical_deployment: canonical,
        latest_deployment: state.latest ?? staged ?? canonical,
      });
    }
    assert.ok(upload && staged);
    assert.equal(pathname, `${ownerPath}/deployments/${upload.id}`);
    return reply(staged);
  };
  /** @type {typeof fetch} */
  const browser = async (target, options) => {
    const url = new URL(String(target));
    assert.equal(url.origin, site);
    assert.equal(options?.method, undefined);
    if (state.deniedOrigins.has(url.origin))
      return new Response(null, { status: 403 });
    const authenticated = new Headers(options?.headers).get("cookie");
    if (!authenticated) return new Response(null, { status: 401 });
    assert.equal(authenticated, `CF_Authorization=${cookie}`);
    assert.ok(state.active);
    probes.push(`${state.active.id} ${url.pathname}`);
    if (state.active.kind === "maintenance" && maintenanceWorker) {
      return maintenanceWorker.fetch(new Request(url, options));
    }
    if (url.pathname === "/api/setup/oci") {
      return Response.json(
        { state: "unavailable" },
        {
          headers: state.failOci
            ? {}
            : {
                "cache-control": "no-store",
                "x-berth-oci-setup": "held-v1",
              },
        },
      );
    }
    if (url.pathname === "/api/setup") {
      const row = database
        .prepare("SELECT stage FROM berth_setup_draft WHERE slot = 1")
        .get();
      return Response.json({ draft: row ?? null });
    }
    if (url.pathname === "/main-ABC12345.js")
      return new Response("export {};", {
        headers: { "content-type": "text/javascript" },
      });
    assert.equal(url.pathname, "/setup");
    if (state.active.kind === "maintenance") {
      return new Response(null, {
        status: 503,
        headers: { "x-berth-owner-maintenance": "1" },
      });
    }
    return new Response(
      state.active.id === candidate.id && state.failCandidate
        ? "<html></html>"
        : ownerHtml(state.active.revision) +
            (requireHeldOci && state.active.revision === candidate.revision
              ? '<meta name="berth-owner-oci" content="held-v1">'
              : ""),
      { headers: { "content-type": "text/html" } },
    );
  };
  const maintenance = {
    ...previous,
    kind: /** @type {const} */ ("maintenance"),
    revision: candidate.revision,
  };
  const ports = {
    ...cloudflareOwnerDeployments(
      { accountId, project, readOnlyProject, site, databaseId, token },
      provider,
    ),
    revision: candidate.revision,
    /** Model Direct Upload accepting a request before the deployment activates. */
    async publish(
      /** @type {import("../scripts/rollout-owner-release.mjs").UploadIntent} */ intent,
    ) {
      assert.equal(evidence.at(-1)?.event, "upload-intent");
      const upload = intent.kind === "release" ? candidate : maintenance;
      writes.push(`${ownerPath}/deployments ${intent.kind}`);
      state.upload = { ...upload, attempt: intent.attempt };
      deployments.set(upload.id, state.upload);
      state.stage = "active";
      state.latest = undefined;
      return upload.id;
    },
    check: (
      /** @type {import("../scripts/rollout-owner-release.mjs").ProductionDeployment} */ deployment,
    ) =>
      checkOwnerDeployment(
        { site, issuer, cookie, requireHeldOci },
        deployment,
        browser,
      ),
    record: (
      /** @type {import("../scripts/rollout-owner-release.mjs").RolloutEvidence} */ entry,
    ) => {
      evidence.push(entry);
    },
  };

  /** Advance the provider only when the rollout pauses for the pending upload. */
  async function advance() {
    if (state.activate && state.upload) {
      assert.equal(evidence.at(-1)?.event, "upload-receipt");
      state.active = state.upload;
      state.stage = "success";
    }
  }

  /** Model the owner's separate maintenance Direct Upload while the canonical route is denied. */
  function installMaintenance() {
    assert.ok(maintenanceWorker);
    assert.ok(state.deniedOrigins.has(site));
    const deployment = {
      ...maintenance,
      id: "00000000-0000-4000-8000-000000000005",
    };
    deployments.set(deployment.id, deployment);
    state.active = deployment;
    return deployment;
  }

  /** Resolve canonical and surviving legacy locators before forwarding an authenticated mutation. */
  function visitOci(
    /** @type {string} */ origin,
    /** @type {"POST" | "PUT"} */ method,
  ) {
    if (state.deniedOrigins.has(origin))
      return new Response(null, { status: 403 });
    const deployment = origin === site ? state.active : previous;
    assert.ok(deployment);
    if (deployment.kind === "maintenance") {
      assert.ok(maintenanceWorker);
      return maintenanceWorker.fetch(
        new Request(`${origin}/api/setup/oci`, { method }),
      );
    }
    if (deployment.id === previous.id) {
      legacyDispatches.push(`${method} ${origin}`);
      return Response.json({ dispatched: true });
    }
    // The guarded release has no approved window in this rehearsal.
    return Response.json({ error: "window-required" }, { status: 409 });
  }

  return {
    state,
    ports,
    draft,
    writes,
    probes,
    evidence,
    advance,
    deployed,
    ownerPath,
    readOnly,
    installMaintenance,
    visitOci,
    legacyDispatches,
  };
}

test("a failed owner check restores the last verified production deploy and preserves saved data", async (t) => {
  const f = pagesFixture(t);
  f.state.failCandidate = true;
  await assert.rejects(
    rollOutOwnerRelease(f.ports, f.advance),
    /Direct Setup revision check failed.*Last verified owner deployment restored/,
  );
  assert.deepEqual(f.writes, [
    `${f.ownerPath}/deployments release`,
    `${f.ownerPath}/deployments/${previous.id}/rollback`,
  ]);
  assert.equal(f.state.active?.id, previous.id);
  assert.deepEqual(
    f.draft.all().map((row) => ({ ...row })),
    [{ slot: 1, stage: "started" }],
  );
  assert.equal(await f.ports.readOnlyProduction(), f.readOnly.id);
  assert.equal(
    f.probes.filter((probe) => probe === `${previous.id} /api/setup`).length,
    2,
  );
  const intent = f.evidence[0];
  assert.equal(intent?.event, "upload-intent");
  assert.deepEqual(intent.anchor, previous);
  assert.deepEqual(
    f.evidence.map((entry) => entry.event),
    ["upload-intent", "upload-receipt"],
  );
});

test("the first release verifies a fail-closed maintenance deployment before publishing Setup", async (t) => {
  const f = pagesFixture(t);
  f.state.active = null;
  await rollOutOwnerRelease(f.ports, f.advance);
  assert.deepEqual(f.writes, [
    `${f.ownerPath}/deployments maintenance`,
    `${f.ownerPath}/deployments release`,
  ]);
  assert.equal(f.probes[0], `${previous.id} /setup`);
  assert.equal(f.state.active, f.state.upload);
  assert.equal(f.state.upload?.id, candidate.id);
});

test("a failed first release restores and rechecks the verified maintenance deployment", async (t) => {
  const f = pagesFixture(t);
  f.state.active = null;
  f.state.failCandidate = true;
  await assert.rejects(
    rollOutOwnerRelease(f.ports, f.advance),
    /Last verified owner deployment restored/,
  );
  assert.deepEqual(f.writes, [
    `${f.ownerPath}/deployments maintenance`,
    `${f.ownerPath}/deployments release`,
    `${f.ownerPath}/deployments/${previous.id}/rollback`,
  ]);
  assert.equal((await f.ports.production()).active?.kind, "maintenance");
  assert.equal(f.probes.at(-1), `${previous.id} /setup`);
});

test("the maintenance rollback artifact fences OCI on the canonical and alternative hostnames", async (t) => {
  const worker = await loadMaintenanceWorker(t);
  for (const origin of [site, ...legacyAliases]) {
    for (const method of ["GET", "POST", "PUT"]) {
      const response = worker.fetch(
        new Request(`${origin}/api/setup/oci`, { method }),
      );
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("x-berth-owner-maintenance"), "1");
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  }
});

test("legacy OCI locators stay fenced from owner cutover through a guarded rollout failure and maintenance rollback", async (t) => {
  const worker = await loadMaintenanceWorker(t);
  const f = pagesFixture(t, true, worker);
  const origins = [site, ...legacyAliases];
  const methods = /** @type {const} */ (["POST", "PUT"]);
  for (const origin of origins) {
    for (const method of methods) {
      assert.deepEqual(await f.visitOci(origin, method).json(), {
        dispatched: true,
      });
    }
  }
  const unfencedDispatches = origins.flatMap((origin) =>
    methods.map((method) => `${method} ${origin}`),
  );
  assert.deepEqual(f.legacyDispatches, unfencedDispatches);

  /** Exercise saved legacy URLs throughout rollout as an authenticated owner. */
  function assertFenced(/** @type {number} */ canonicalStatus) {
    for (const origin of origins) {
      for (const method of methods) {
        const response = f.visitOci(origin, method);
        assert.equal(
          response.status,
          origin === site ? canonicalStatus : 403,
          `${method} ${origin}`,
        );
        if (response.status === 503) {
          assert.equal(response.headers.get("x-berth-owner-maintenance"), "1");
        }
      }
    }
    assert.deepEqual(f.legacyDispatches, unfencedDispatches);
  }

  for (const origin of origins) f.state.deniedOrigins.add(origin);
  assertFenced(403);
  const maintenance = f.installMaintenance();
  assertFenced(403);
  f.state.deniedOrigins.delete(site);
  assertFenced(503);
  f.state.failOci = true;
  await assert.rejects(
    rollOutOwnerRelease(f.ports, async () => {
      await f.advance();
      assert.equal(f.state.active?.id, candidate.id);
      assertFenced(409);
    }),
    /Held OCI Setup route.*Last verified owner deployment restored/,
  );
  assert.deepEqual((await f.ports.production()).active, maintenance);
  assert.deepEqual(f.writes, [
    `${f.ownerPath}/deployments release`,
    `${f.ownerPath}/deployments/${maintenance.id}/rollback`,
  ]);
  assertFenced(503);
  assert.deepEqual(
    f.draft.all().map((row) => ({ ...row })),
    [{ slot: 1, stage: "started" }],
  );
});

test("held OCI rollout rejects a legacy rollback anchor without probing the legacy OCI route", async (t) => {
  const f = pagesFixture(t, true);
  await assert.rejects(
    rollOutOwnerRelease(f.ports, f.advance),
    /Held OCI Setup capability/,
  );
  assert.deepEqual(f.writes, []);
  assert.equal(
    f.probes.some((probe) => probe.endsWith(" /api/setup/oci")),
    false,
  );
});

test("held OCI rollout probes the guarded route and restores maintenance if the route loses the guard", async (t) => {
  const passing = pagesFixture(t, true);
  passing.state.active = null;
  await rollOutOwnerRelease(passing.ports, passing.advance);
  assert.equal((await passing.ports.production()).active?.id, candidate.id);
  assert.equal(passing.probes.includes(`${candidate.id} /api/setup/oci`), true);

  const unsafe = pagesFixture(t, true);
  unsafe.state.active = null;
  unsafe.state.failOci = true;
  await assert.rejects(
    rollOutOwnerRelease(unsafe.ports, unsafe.advance),
    /Held OCI Setup route.*Last verified owner deployment restored/,
  );
  assert.equal((await unsafe.ports.production()).active?.kind, "maintenance");
  assert.deepEqual(
    unsafe.draft.all().map((row) => ({ ...row })),
    [{ slot: 1, stage: "started" }],
  );
});

test("a delayed upload is accepted only after it becomes the exact owner production deployment", async (t) => {
  const f = pagesFixture(t);
  let polls = 0;
  await rollOutOwnerRelease(f.ports, async () => {
    polls++;
    assert.equal(f.state.active?.id, previous.id);
    // A terminal success on an earlier stage is still a pending deployment.
    f.state.stageName = polls === 1 ? "build" : "deploy";
    f.state.stage = "success";
    if (polls === 3) await f.advance();
  });
  assert.equal(polls, 3);
  assert.equal(f.state.active?.id, candidate.id);
  assert.deepEqual(f.writes, [`${f.ownerPath}/deployments release`]);
});

test("pending activation stops at a bounded wait and keeps the receipt for reconciliation", async (t) => {
  const f = pagesFixture(t);
  f.state.activate = false;
  await assert.rejects(
    rollOutOwnerRelease(f.ports, f.advance),
    /activation is uncertain.*reconcile/i,
  );
  assert.deepEqual(f.writes, [`${f.ownerPath}/deployments release`]);
  const receipt = f.evidence.at(-1);
  assert.equal(receipt?.event, "upload-receipt");
  assert.equal(receipt?.candidate.id, candidate.id);
});

test("a missing receipt keeps the upload intent and makes rollback a reconciliation decision", async (t) => {
  const f = pagesFixture(t);
  await assert.rejects(
    rollOutOwnerRelease(
      {
        ...f.ports,
        async publish(intent) {
          await f.ports.publish(intent);
          f.state.active = f.state.upload;
          f.state.stage = "success";
          throw Error("Owner deployment receipt is unavailable.");
        },
      },
      f.advance,
    ),
    /receipt is unavailable.*no longer points to the exact candidate/,
  );
  const intent = f.evidence[0];
  assert.equal(intent?.event, "upload-intent");
  assert.equal(intent.intent.attempt, f.state.active?.attempt);
  assert.deepEqual(intent.anchor, previous);
  assert.equal(f.evidence.length, 1);
  assert.deepEqual(f.writes, [`${f.ownerPath}/deployments release`]);
});

test("rollback leaves another deployment of the same revision active", async (t) => {
  const f = pagesFixture(t);
  const concurrent = {
    ...candidate,
    id: "00000000-0000-4000-8000-000000000005",
  };
  await assert.rejects(
    rollOutOwnerRelease(
      {
        ...f.ports,
        async check(deployment) {
          if (deployment.id !== candidate.id) return f.ports.check(deployment);
          f.state.active = concurrent;
          throw Error("Direct Setup check failed.");
        },
      },
      f.advance,
    ),
    /Direct Setup check failed.*no longer points to the exact candidate/,
  );
  assert.equal(f.state.active, concurrent);
  assert.deepEqual(f.writes, [`${f.ownerPath}/deployments release`]);
});

test("first release can proceed past a failed, canceled or preview deployment but not pending production", async (t) => {
  for (const [environment, status] of [
    ["production", "failure"],
    ["production", "canceled"],
    ["preview", "active"],
    ["production", "active"],
  ]) {
    const f = pagesFixture(t);
    f.state.active = null;
    f.state.latest = f.deployed(candidate, environment, status);
    if (environment === "production" && status === "active") {
      await assert.rejects(
        rollOutOwnerRelease(f.ports, f.advance),
        /production deployment is still pending/,
      );
      assert.deepEqual(f.writes, []);
    } else {
      await rollOutOwnerRelease(f.ports, f.advance);
      assert.equal(f.state.upload?.id, candidate.id);
    }
  }
});

test("the post-deploy check verifies the signed-in Setup revision, D1 read and signed-out denial without following redirects", async () => {
  /** @type {[string, string | null][]} */
  const requests = [];
  /** @type {typeof fetch} */
  const browser = async (target, options) => {
    const url = new URL(String(target));
    assert.equal(url.origin, site);
    assert.equal(url.search, "");
    assert.equal(options?.redirect, "manual");
    assert.equal(options?.method, undefined);
    const authenticated = new Headers(options.headers).get("cookie");
    requests.push([url.pathname, authenticated]);
    if (!authenticated) {
      return url.pathname === "/setup"
        ? Response.redirect(
            `${issuer}/cdn-cgi/access/login/owner.example.invalid`,
            302,
          )
        : new Response(null, { status: 401 });
    }
    if (url.pathname === "/setup")
      return new Response(ownerHtml(candidate.revision), {
        headers: { "content-type": "text/html" },
      });
    if (url.pathname === "/main-ABC12345.js")
      return new Response("export {};", {
        headers: { "content-type": "text/javascript" },
      });
    return Response.json({ draft: { stage: "started" } });
  };
  await checkOwnerDeployment({ site, issuer, cookie }, candidate, browser);
  assert.deepEqual(requests, [
    ["/setup", null],
    ["/api/setup", null],
    ["/setup", `CF_Authorization=${cookie}`],
    ["/main-ABC12345.js", `CF_Authorization=${cookie}`],
    ["/api/setup", `CF_Authorization=${cookie}`],
  ]);
  await assert.rejects(
    checkOwnerDeployment(
      { site, issuer, cookie },
      candidate,
      async () => new Response(null, { status: 200 }),
    ),
    /Signed-out Setup denial check failed/,
  );
  await assert.rejects(
    checkOwnerDeployment(
      { site, issuer, cookie },
      { ...candidate, revision: previous.revision },
      browser,
    ),
    /Direct Setup revision check failed/,
  );
});

test("the owner check rejects a marker-only shell, missing module and oversize response", async () => {
  const marker = `<meta name="berth-owner-revision" content="${candidate.revision}">`;
  for (const [html, module, draft, error] of /** @type {const} */ ([
    [marker, "export {};", "", /Direct Setup application shell/],
    [ownerHtml(candidate.revision), null, "", /Direct Setup module/],
    [
      ownerHtml(candidate.revision),
      "export {};",
      JSON.stringify({ draft: null }) + " ".repeat(2048),
      /Owner Setup storage/,
    ],
    [
      ownerHtml(candidate.revision) + " ".repeat(1024 * 1024),
      "export {};",
      "",
      /Direct Setup revision/,
    ],
  ])) {
    await assert.rejects(
      checkOwnerDeployment(
        { site, issuer, cookie },
        candidate,
        async (target, options) => {
          if (!new Headers(options?.headers).get("cookie"))
            return new Response(null, { status: 401 });
          const { pathname } = new URL(String(target));
          if (pathname === "/setup")
            return new Response(html, {
              headers: { "content-type": "text/html" },
            });
          if (pathname.endsWith(".js")) {
            return new Response(module, {
              status: module ? 200 : 404,
              headers: { "content-type": "text/javascript" },
            });
          }
          return new Response(draft, {
            headers: { "content-type": "application/json" },
          });
        },
      ),
      error,
    );
  }
});

test("the Wrangler JSONL receipt identifies one exact project deployment without retaining URLs", () => {
  const entry = {
    type: "pages-deploy",
    version: 1,
    pages_project: "owner-fixture",
    deployment_id: candidate.id,
    url: "https://private-pages-origin.example.invalid",
  };
  const output = (/** @type {object[]} */ entries) =>
    entries.map((item) => JSON.stringify(item)).join("\n");
  assert.equal(
    wranglerDeploymentId(
      output([
        { type: "wrangler-session", version: 1 },
        entry,
        { ...entry, type: "pages-deploy-detailed" },
      ]),
      "owner-fixture",
    ),
    candidate.id,
  );
  for (const invalid of [
    [entry, entry],
    [{ ...entry, pages_project: "other-project" }],
    [{ ...entry, deployment_id: "invalid-id" }],
  ]) {
    assert.throws(
      () => wranglerDeploymentId(output(invalid), "owner-fixture"),
      /receipt is unavailable/,
    );
  }
  assert.throws(
    () => wranglerDeploymentId("{private", "owner-fixture"),
    /receipt is unavailable/,
  );
});

test("the Pages API cancels an oversized streaming response and redacts its body", async () => {
  let canceled = false;
  let chunks = 0;
  const deployments = cloudflareOwnerDeployments(
    {
      accountId: "1".repeat(32),
      project: "owner-fixture",
      readOnlyProject: "history-fixture",
      site,
      databaseId: previous.id,
      token: "synthetic-token",
    },
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                "private provider details".repeat(20_000),
              ),
            );
            if (++chunks === 4) controller.close();
          },
          cancel() {
            canceled = true;
          },
        }),
      ),
  );
  await assert.rejects(deployments.production(), {
    message: "Cloudflare Pages project lookup failed.",
  });
  assert.equal(canceled, true);
});

test("only a versioned published release whose tag still resolves to the event's checked-out commit qualifies", () => {
  const event = {
    action: "published",
    release: { tag_name: "v1.2.3", draft: false },
  };
  const gitHub = {
    GITHUB_EVENT_NAME: "release",
    GITHUB_REF: "refs/tags/v1.2.3",
    GITHUB_SHA: candidate.revision,
  };
  /** @param {string} ref */
  const resolve = (ref) => {
    assert.ok(["HEAD", "refs/tags/v1.2.3^{commit}"].includes(ref));
    return candidate.revision;
  };
  /** @param {string} revision */
  const reviewed = (revision) => revision === candidate.revision;
  assert.equal(
    ownerReleaseRevision(gitHub, event, resolve, reviewed),
    candidate.revision,
  );
  assert.throws(
    () => ownerReleaseRevision(gitHub, event, resolve, () => false),
    /reachable from origin\/main/,
  );
  for (const other of ["push", "pull_request", "workflow_dispatch"]) {
    assert.throws(
      () =>
        ownerReleaseRevision(
          { ...gitHub, GITHUB_EVENT_NAME: other },
          event,
          resolve,
          reviewed,
        ),
      /published versioned release/,
    );
  }
  for (const other of [
    { ...event, action: "edited" },
    { ...event, release: { ...event.release, draft: true } },
    { ...event, release: { ...event.release, tag_name: "production" } },
  ]) {
    assert.throws(
      () => ownerReleaseRevision(gitHub, other, resolve, reviewed),
      /published versioned release/,
    );
  }
  assert.throws(
    () =>
      ownerReleaseRevision(
        gitHub,
        event,
        (ref) => (ref === "HEAD" ? candidate.revision : previous.revision),
        reviewed,
      ),
    /does not match the published release/,
  );
  assert.throws(
    () =>
      ownerReleaseRevision(
        gitHub,
        event,
        (ref) => (ref === "HEAD" ? previous.revision : candidate.revision),
        reviewed,
      ),
    /does not match the published release/,
  );
});

test("the Cloudflare adapter confines rollback to the owner project and requires its pinned production D1 binding", async (t) => {
  const f = pagesFixture(t);
  assert.deepEqual(await f.ports.production(), {
    active: previous,
    pending: false,
  });
  assert.equal(await f.ports.readOnlyProduction(), f.readOnly.id);
  await f.ports.restore(previous);
  assert.deepEqual(f.writes, [
    `${f.ownerPath}/deployments/${previous.id}/rollback`,
  ]);
  const { boundAccount, boundOrigin } = f.state;
  f.state.boundAccount = "2".repeat(32);
  await assert.rejects(f.ports.production(), /pinned Setup Pages identity/);
  f.state.boundAccount = boundAccount;
  f.state.boundOrigin = "https://another.example.invalid";
  await assert.rejects(f.ports.production(), /pinned Setup Pages identity/);
  f.state.boundOrigin = boundOrigin;
  f.state.boundDatabase = "00000000-0000-4000-8000-000000000009";
  await assert.rejects(f.ports.production(), /pinned Setup database/);
});
