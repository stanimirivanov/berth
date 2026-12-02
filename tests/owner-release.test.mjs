import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { cloudflareOwnerDeployments } from "../scripts/deploy-owner-release.mjs";
import { ownerReleaseRevision } from "../scripts/package-owner-release.mjs";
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

test("a failed owner check restores the last verified production deploy and preserves saved data", async (t) => {
  /** @type {import("../scripts/rollout-owner-release.mjs").ProductionDeployment} */
  let production = previous;
  const readOnlyProduction = "current-read-only-deployment";
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  database.exec(readFileSync("sql/setup-draft.sql", "utf8"));
  database.exec(
    "INSERT INTO berth_setup_draft (slot, stage) VALUES (1, 'started')",
  );
  const draft = database.prepare(
    "SELECT stage FROM berth_setup_draft WHERE slot = 1",
  );
  /** @type {string[]} */
  const events = [];

  await assert.rejects(
    rollOutOwnerRelease({
      revision: candidate.revision,
      async production() {
        return production;
      },
      async readOnlyProduction() {
        return readOnlyProduction;
      },
      async check(deployment) {
        events.push(`check ${deployment.id}`);
        assert.equal(deployment.id, production.id);
        assert.equal(draft.get()?.stage, "started");
        if (deployment.id === candidate.id) {
          throw Error("Direct Setup check failed.");
        }
      },
      async publish(kind) {
        assert.equal(kind, "release");
        events.push("publish");
        production = candidate;
      },
      async restore(deployment) {
        events.push(`restore ${deployment.id}`);
        production = deployment;
      },
    }),
    /Direct Setup check failed.*Last verified owner deployment restored/,
  );

  assert.deepEqual(events, [
    `check ${previous.id}`,
    "publish",
    `check ${candidate.id}`,
    `restore ${previous.id}`,
    `check ${previous.id}`,
  ]);
  assert.deepEqual(production, previous);
  assert.equal(draft.get()?.stage, "started");
  assert.equal(readOnlyProduction, "current-read-only-deployment");
});

test("the first release verifies a fail-closed maintenance deployment before publishing Setup", async () => {
  const maintenance = {
    ...previous,
    revision: candidate.revision,
    kind: /** @type {const} */ ("maintenance"),
  };
  /** @type {typeof maintenance | typeof candidate | null} */
  let production = null;
  /** @type {string[]} */
  const events = [];
  await assert.rejects(
    rollOutOwnerRelease({
      revision: candidate.revision,
      async production() {
        return production;
      },
      async readOnlyProduction() {
        return "current-read-only-deployment";
      },
      async check(deployment) {
        events.push(`check ${deployment.kind}`);
        if (deployment.kind === "release")
          throw Error("Signed-out Setup denial check failed.");
      },
      async publish(kind) {
        events.push(`publish ${kind}`);
        production = kind === "maintenance" ? maintenance : candidate;
      },
      async restore(deployment) {
        assert.deepEqual(deployment, maintenance);
        production = maintenance;
      },
    }),
    /Signed-out Setup denial check failed.*Last verified owner deployment restored/,
  );
  assert.deepEqual(events, [
    "publish maintenance",
    "check maintenance",
    "publish release",
    "check release",
    "check maintenance",
  ]);
  assert.deepEqual(production, maintenance);
});

test("the post-deploy check verifies the signed-in Setup revision, D1 read and signed-out denial without following redirects", async () => {
  const site = "https://owner.example.invalid";
  const issuer = "https://team.cloudflareaccess.com";
  const cookie = "synthetic-owner-session";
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
    return url.pathname === "/setup"
      ? new Response(
          `<meta name="berth-owner-revision" content="${candidate.revision}">`,
          { headers: { "content-type": "text/html" } },
        )
      : Response.json({ draft: { stage: "started" } });
  };
  await checkOwnerDeployment({ site, issuer, cookie }, candidate, browser);
  assert.deepEqual(requests, [
    ["/setup", null],
    ["/api/setup", null],
    ["/setup", `CF_Authorization=${cookie}`],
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

test("the Cloudflare adapter confines rollback to the owner project and requires its pinned production D1 binding", async () => {
  const accountId = "1".repeat(32);
  const project = "owner-fixture";
  const readOnlyProject = "history-fixture";
  const site = "https://owner.example.invalid";
  const databaseId = "00000000-0000-4000-8000-000000000003";
  const token = "synthetic-management-token";
  /** @type {string[]} */
  const paths = [];
  let boundDatabase = databaseId;
  /** @type {typeof fetch} */
  const api = async (target, options) => {
    const url = new URL(String(target));
    assert.equal(url.origin, "https://api.cloudflare.com");
    assert.equal(options?.redirect, "error");
    assert.equal(
      new Headers(options?.headers).get("authorization"),
      `Bearer ${token}`,
    );
    paths.push(url.pathname);
    if (options?.method === "POST")
      return Response.json({ success: true, result: { id: previous.id } });
    const name = url.pathname.endsWith(project) ? project : readOnlyProject;
    return Response.json({
      success: true,
      result: {
        name,
        source: null,
        production_branch: "main",
        domains: [new URL(site).hostname],
        deployment_configs: {
          production: {
            compatibility_date: "2024-11-11",
            fail_open: false,
            d1_databases: { BERTH_SETUP_DB: { id: boundDatabase } },
          },
        },
        canonical_deployment: {
          id: previous.id,
          environment: "production",
          latest_stage: { status: "success" },
          deployment_trigger: {
            metadata: {
              branch: "main",
              commit_hash: previous.revision,
              commit_message: "Berth owner release",
              commit_dirty: false,
            },
          },
        },
      },
    });
  };
  const deployments = cloudflareOwnerDeployments(
    { accountId, project, readOnlyProject, site, databaseId, token },
    api,
  );
  assert.deepEqual(await deployments.production(), previous);
  assert.equal(await deployments.readOnlyProduction(), previous.id);
  await deployments.restore(previous);
  assert.deepEqual(paths, [
    `/client/v4/accounts/${accountId}/pages/projects/${project}`,
    `/client/v4/accounts/${accountId}/pages/projects/${readOnlyProject}`,
    `/client/v4/accounts/${accountId}/pages/projects/${project}/deployments/${previous.id}/rollback`,
  ]);
  boundDatabase = "00000000-0000-4000-8000-000000000009";
  await assert.rejects(deployments.production(), /pinned Setup database/);
});
