import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  heldOciMarker,
  heldOciVersion,
  maintenanceHeader,
  revisionMarker,
} from "./rollout-owner-release.mjs";

/** Pinned compiler and uploader shared by release and ordinary verification. */
export const wrangler = "wrangler@4.168.0";

/** Staged owner Pages project root, with functions and browser assets. */
export const ownerPages = "ui/dist/owner-setup/ui";

/** Cloudflare Pages compatibility date verified for this artifact. */
export const pagesCompatibilityDate = "2024-11-11";

const version =
  /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * Accept only GitHub's published release commit, and peel the matching tag
 * independently so a moved or missing tag cannot switch the source.
 * @param {NodeJS.ProcessEnv} environment
 * @param {{action?: unknown, release?: {tag_name?: unknown, draft?: unknown}}} event
 * @param {(ref: string) => string} resolveCommit
 * @param {(revision: string) => boolean} isReviewed
 */
export function ownerReleaseRevision(
  environment,
  event,
  resolveCommit,
  isReviewed,
) {
  const sha = environment.GITHUB_SHA ?? "";
  const tag = event?.release?.tag_name;
  if (
    environment.GITHUB_EVENT_NAME !== "release" ||
    event?.action !== "published" ||
    event.release?.draft !== false ||
    typeof tag !== "string" ||
    !version.test(tag) ||
    environment.GITHUB_REF !== `refs/tags/${tag}` ||
    !/^[0-9a-f]{40}$/.test(sha)
  ) {
    throw Error("Owner deployment requires a published versioned release.");
  }
  if (
    resolveCommit("HEAD") !== sha ||
    resolveCommit(`refs/tags/${tag}^{commit}`) !== sha
  ) {
    throw Error("Checked-out revision does not match the published release.");
  }
  if (!isReviewed(sha))
    throw Error("Published release must be reachable from origin/main.");
  return sha;
}

/** Read the verified release revision from Actions' event and checked-out Git refs. */
export function checkedOutReleaseRevision() {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) throw Error("GitHub release event is unavailable.");
  return ownerReleaseRevision(
    process.env,
    JSON.parse(readFileSync(path, "utf8")),
    gitCommit,
    isReviewedCommit,
  );
}

/** Resolve one fixed Git reference without printing remote or repository details. */
function gitCommit(/** @type {string} */ ref) {
  try {
    return execFileSync("git", ["rev-parse", "--verify", ref], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/** Require the tagged commit to appear in the fetched, verified main history. */
function isReviewedCommit(/** @type {string} */ revision) {
  try {
    execFileSync(
      "git",
      ["merge-base", "--is-ancestor", revision, "refs/remotes/origin/main"],
      { stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

/** Package the exact Setup revision and verify both staged and compiled routes. */
function packageOwnerRelease(/** @type {string} */ revision) {
  assert.match(revision, /^[0-9a-f]{40}$/);
  execFileSync("pnpm", ["run", "build:ui:setup"], { stdio: "inherit" });
  const htmlPath = join(ownerPages, "browser", "setup.html");
  const html = readFileSync(htmlPath, "utf8");
  assert.ok(html.includes("</head>"), "Setup entry point has no head");
  writeFileSync(
    htmlPath,
    html.replace(
      "</head>",
      `<meta name="${revisionMarker}" content="${revision}"><meta name="${heldOciMarker}" content="${heldOciVersion}"></head>`,
    ),
  );
  const scratch = mkdtempSync(join(tmpdir(), "berth-owner-pages-"));
  try {
    const routesPath = join(scratch, "routes.json");
    execFileSync(
      "pnpm",
      [
        "dlx",
        wrangler,
        "pages",
        "functions",
        "build",
        "functions",
        "--outdir",
        join(scratch, "worker"),
        "--output-routes-path",
        routesPath,
        "--compatibility-date",
        pagesCompatibilityDate,
      ],
      {
        cwd: ownerPages,
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
        stdio: "inherit",
      },
    );
    for (const routePath of [
      join(ownerPages, "browser", "_routes.json"),
      routesPath,
    ]) {
      const { version, include, exclude } = JSON.parse(
        readFileSync(routePath, "utf8"),
      );
      assert.deepEqual(
        { version, include: include.toSorted(), exclude },
        {
          version: 1,
          include: [
            "/api/setup",
            "/api/setup/neon",
            "/api/setup/oci",
            "/api/setup/readiness",
            "/setup",
          ],
          exclude: [],
        },
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Stage a provider-free rollback worker in an existing scratch directory. */
export function stageOwnerMaintenance(/** @type {string} */ directory) {
  const browser = join(directory, "browser");
  mkdirSync(browser);
  writeFileSync(
    join(browser, "_worker.js"),
    `export default {
  fetch() {
    return new Response("Berth Setup temporarily unavailable.", {
      status: 503,
      headers: { "cache-control": "no-store", "${maintenanceHeader}": "1" },
    });
  },
};
`,
  );
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "release") packageOwnerRelease(checkedOutReleaseRevision());
  else if (mode === "fixture") packageOwnerRelease(gitCommit("HEAD"));
  else if (mode === "maintenance") {
    const scratch = mkdtempSync(join(tmpdir(), "berth-owner-maintenance-"));
    stageOwnerMaintenance(scratch);
    console.log(join(scratch, "browser"));
  } else throw Error("Use release, fixture, or maintenance packaging mode.");
}
