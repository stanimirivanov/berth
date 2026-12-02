import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkedOutReleaseRevision,
  ownerPages,
  pagesCompatibilityDate,
  wrangler,
} from "./package-owner-release.mjs";
import {
  checkOwnerDeployment,
  maintenanceHeader,
  readOwnerBody,
  rollOutOwnerRelease,
} from "./rollout-owner-release.mjs";

/**
 * A verified owner deployment used as the production rollback target.
 * @typedef {import("./rollout-owner-release.mjs").ProductionDeployment} ProductionDeployment
 */

/**
 * Minimal validated metadata sent with every owner upload.
 * @typedef {import("./rollout-owner-release.mjs").UploadIntent} UploadIntent
 */

/**
 * Exact receipt used for bounded Pages status checks.
 * @typedef {import("./rollout-owner-release.mjs").CandidateDeployment} CandidateDeployment
 */

/**
 * Private credentials and pinned deployment destinations for the release job.
 * @typedef {{ accountId: string, databaseId: string, project: string, readOnlyProject: string, site: string, token: string }} CloudflareOwnerConfig
 */

const uuidPattern = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const uuid = new RegExp(`^${uuidPattern}$`);
const branch = "main";
const messagePattern = new RegExp(
  `^Berth owner (release|maintenance)(?: \\((${uuidPattern})\\))?$`,
);
const receiptLimit = 32 * 1024;

/**
 * Distinguish terminal Pages results from work that can still become active.
 * @param {{latest_stage?: {name?: string, status?: string}, is_skipped?: boolean} | null | undefined} deployment
 */
function deploymentStatus(deployment) {
  const stage = deployment?.latest_stage;
  if (
    deployment?.is_skipped === true ||
    ["failure", "canceled", "skipped"].includes(stage?.status ?? "")
  )
    return "failed";
  if (stage?.name === "deploy" && stage.status === "success") return "deployed";
  if (
    ["queued", "initialize", "clone_repo", "build", "deploy"].includes(
      stage?.name ?? "",
    ) &&
    ["success", "idle", "active"].includes(stage?.status ?? "")
  )
    return "pending";
  return "unknown";
}

/**
 * Project only the expected production metadata from a Pages deployment.
 * Historical releases with a fixed commit message remain rollback candidates.
 * @param {{id?: unknown, environment?: unknown, deployment_trigger?: {metadata?: {branch?: unknown, commit_dirty?: unknown, commit_hash?: unknown, commit_message?: unknown}}} | null | undefined} deployment
 * @returns {ProductionDeployment}
 */
function ownerDeployment(deployment) {
  const metadata = deployment?.deployment_trigger?.metadata;
  const message =
    typeof metadata?.commit_message === "string"
      ? messagePattern.exec(metadata.commit_message)
      : null;
  const kind = message?.[1];
  if (
    deployment?.environment !== "production" ||
    typeof deployment.id !== "string" ||
    !uuid.test(deployment.id) ||
    metadata?.branch !== branch ||
    metadata.commit_dirty !== false ||
    typeof metadata.commit_hash !== "string" ||
    !/^[0-9a-f]{40}$/.test(metadata.commit_hash) ||
    (kind !== "maintenance" && kind !== "release")
  ) {
    throw Error(
      "Owner production deployment did not match a supported release or maintenance deployment.",
    );
  }
  const attempt = message?.[2];
  return {
    id: deployment.id,
    revision: metadata.commit_hash,
    kind,
    ...(attempt ? { attempt } : {}),
  };
}

/**
 * Verify the Direct Upload destination and the persistent binding, and expose
 * rollback for verified production IDs on only the owner Pages project.
 * @param {CloudflareOwnerConfig} config
 * @param {typeof fetch} request
 */
export function cloudflareOwnerDeployments(config, request = fetch) {
  const { accountId, databaseId, project, readOnlyProject, site, token } =
    config;
  const projects = `https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/`;

  /**
   * Send a bounded Pages request to the fixed API origin and redact provider failures.
   * @param {string} resource
   * @param {"GET" | "POST"} method
   */
  async function cloudflare(resource, method) {
    try {
      const response = await request(`${projects}${resource}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      const result = JSON.parse(await readOwnerBody(response, 256 * 1024));
      if (response.ok && result?.success === true && result.result) {
        return result.result;
      }
    } catch {
      // Authentication, response bodies and provider details stay private.
    }
    throw Error(
      `Cloudflare Pages ${method === "GET" ? "project lookup" : "rollback"} failed.`,
    );
  }

  return {
    /**
     * Resolve the live production deployment after validating its destination and bindings.
     * @returns {Promise<import("./rollout-owner-release.mjs").ProductionState>}
     */
    async production() {
      const owner = await cloudflare(project, "GET");
      const host = new URL(site).hostname;
      if (
        owner.name !== project ||
        owner.source != null ||
        owner.production_branch !== branch ||
        (owner.subdomain !== host &&
          (!Array.isArray(owner.domains) || !owner.domains.includes(host)))
      ) {
        throw Error(
          "Owner Pages project, production branch or Access origin did not match.",
        );
      }
      const settings = owner.deployment_configs?.production;
      if (settings?.d1_databases?.BERTH_SETUP_DB?.id !== databaseId) {
        throw Error("Owner production is missing the pinned Setup database.");
      }
      const pagesAccount = settings.env_vars?.BERTH_SETUP_PAGES_ACCOUNT_ID;
      const pagesOrigin = settings.env_vars?.BERTH_SETUP_PAGES_ORIGIN;
      if (
        pagesAccount?.type !== "plain_text" ||
        pagesAccount.value !== accountId ||
        pagesOrigin?.type !== "plain_text" ||
        pagesOrigin.value !== site
      ) {
        throw Error(
          "Owner production is missing the pinned Setup Pages identity.",
        );
      }
      if (
        settings.fail_open !== false ||
        typeof settings.compatibility_date !== "string" ||
        settings.compatibility_date.slice(0, 10) !== pagesCompatibilityDate
      ) {
        throw Error(
          "Owner Pages production must use verified compatibility settings and fail closed.",
        );
      }
      const latest = owner.latest_deployment;
      const canonical = owner.canonical_deployment;
      const latestStatus = deploymentStatus(latest);
      const pending =
        latest != null &&
        latest.environment !== "preview" &&
        latestStatus !== "failed" &&
        (canonical === null || latestStatus !== "deployed");
      if (canonical === null) return { active: null, pending };
      if (deploymentStatus(canonical) !== "deployed")
        throw Error("Canonical owner production deployment is unavailable.");
      return { active: ownerDeployment(canonical), pending };
    },
    /**
     * Look up only the exact receipt ID and verify its original dispatch metadata.
     * @param {CandidateDeployment} candidate
     */
    async status(candidate) {
      if (!uuid.test(candidate.id))
        throw Error("Invalid owner deployment receipt.");
      const deployment = await cloudflare(
        `${project}/deployments/${candidate.id}`,
        "GET",
      );
      const received = ownerDeployment(deployment);
      if (
        deployment.project_name !== project ||
        received.id !== candidate.id ||
        received.revision !== candidate.revision ||
        received.kind !== candidate.kind ||
        received.attempt !== candidate.attempt
      ) {
        throw Error(
          "Pages deployment did not match the recorded owner upload.",
        );
      }
      const state = deploymentStatus(deployment);
      if (state === "unknown")
        throw Error("Owner deployment status is uncertain.");
      return state;
    },
    /** Observe the existing read-only project without modifying it. */
    async readOnlyProduction() {
      const readOnly = await cloudflare(readOnlyProject, "GET");
      const deployment = readOnly.canonical_deployment;
      if (
        readOnly.name !== readOnlyProject ||
        deployment?.environment !== "production" ||
        deployment.latest_stage?.status !== "success" ||
        !uuid.test(deployment.id ?? "")
      ) {
        throw Error("Read-only Pages production deployment was not found.");
      }
      return deployment.id;
    },
    /**
     * Roll back owner production to the verified pre-upload deployment.
     * @param {ProductionDeployment} deployment
     */
    async restore(deployment) {
      if (!uuid.test(deployment.id))
        throw Error("Invalid owner rollback target.");
      const restored = await cloudflare(
        `${project}/deployments/${deployment.id}/rollback`,
        "POST",
      );
      if (restored.id !== deployment.id)
        throw Error("Cloudflare did not identify the rollback target.");
    },
  };
}

/**
 * Read the pinned Wrangler v1 Pages JSONL output without retaining other fields.
 * A missing, conflicting or malformed receipt leaves the upload unresolved.
 * @param {string} output
 * @param {string} project
 */
export function wranglerDeploymentId(output, project) {
  const unavailable =
    "Owner deployment receipt is unavailable. Reconcile the recorded upload attempt in Pages.";
  try {
    const receipts = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry?.type === "pages-deploy");
    const entry = receipts[0];
    if (
      receipts.length === 1 &&
      entry.version === 1 &&
      entry.pages_project === project &&
      typeof entry.deployment_id === "string" &&
      uuid.test(entry.deployment_id)
    ) {
      return entry.deployment_id;
    }
  } catch {
    // JSONL may include private URLs and unreleased provider messages.
  }
  throw Error(unavailable);
}

/**
 * Read the private Wrangler output without allocating memory for a larger file.
 * @param {string} path
 */
function wranglerOutput(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const data = Buffer.alloc(receiptLimit + 1);
    const size = readSync(fd, data, 0, data.byteLength, null);
    return size > receiptLimit ? "" : data.toString("utf8", 0, size);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Upload only to the owner's production branch, either the validated release
 * package or a minimal maintenance response with no database access.
 * @param {CloudflareOwnerConfig} config
 * @param {UploadIntent} intent
 */
function publish(config, intent) {
  const maintenance = intent.kind === "maintenance";
  const scratch = mkdtempSync(join(tmpdir(), "berth-owner-upload-"));
  const cwd = maintenance ? scratch : ownerPages;
  const output = join(scratch, "wrangler.jsonl");
  try {
    if (maintenance) {
      mkdirSync(join(cwd, "browser"));
      writeFileSync(
        join(cwd, "browser", "_worker.js"),
        `export default {
  fetch() {
    return new Response("Berth Setup temporarily unavailable.", {
      status: 503,
      headers: { "cache-control": "no-store", "${maintenanceHeader}": "1" },
    });
  },
};\n`,
      );
    }
    const { BERTH_OWNER_ACCESS_SESSION: _, ...environment } = process.env;
    // Wrangler's exit status cannot prove that Pages did or did not activate.
    spawnSync(
      "pnpm",
      [
        "dlx",
        wrangler,
        "pages",
        "deploy",
        "browser",
        "--project-name",
        config.project,
        "--branch",
        branch,
        "--commit-hash",
        intent.revision,
        "--commit-message",
        `Berth owner ${intent.kind} (${intent.attempt})`,
        "--commit-dirty=false",
      ],
      {
        cwd,
        env: {
          ...environment,
          WRANGLER_SEND_METRICS: "false",
          WRANGLER_OUTPUT_FILE_PATH: output,
          WRANGLER_LOG_PATH: join(scratch, "wrangler.log"),
        },
        stdio: "ignore",
        timeout: 120_000,
        killSignal: "SIGKILL",
      },
    );
    return wranglerDeploymentId(wranglerOutput(output), config.project);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Validate production inputs before making any authorized network request. */
async function deployOwnerRelease() {
  const revision = checkedOutReleaseRevision();
  const {
    CLOUDFLARE_ACCOUNT_ID: accountId = "",
    CLOUDFLARE_API_TOKEN: token = "",
    BERTH_OWNER_PAGES_PROJECT: project = "",
    BERTH_READ_ONLY_PAGES_PROJECT: readOnlyProject = "",
    BERTH_OWNER_ORIGIN: site = "",
    BERTH_SETUP_ACCESS_ISSUER: issuer = "",
    BERTH_SETUP_D1_ID: databaseId = "",
    BERTH_OWNER_ACCESS_SESSION: cookie = "",
  } = process.env;
  const siteUrl = URL.parse(site);
  const projectName = /^[a-z\d][a-z\d-]{0,62}$/;
  if (
    !/^[0-9a-f]{32}$/.test(accountId) ||
    !token ||
    !projectName.test(project) ||
    !projectName.test(readOnlyProject) ||
    project === readOnlyProject ||
    siteUrl?.protocol !== "https:" ||
    siteUrl.origin !== site ||
    !/^https:\/\/[a-z\d][a-z\d-]{0,62}\.cloudflareaccess\.com$/.test(issuer) ||
    !uuid.test(databaseId) ||
    cookie.length > 8192 ||
    !/^[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+$/i.test(cookie)
  ) {
    throw Error(
      "Owner release environment configuration is incomplete or invalid.",
    );
  }
  const config = {
    accountId,
    token,
    project,
    readOnlyProject,
    site,
    databaseId,
  };
  await rollOutOwnerRelease({
    ...cloudflareOwnerDeployments(config),
    revision,
    /** Upload only the staged release package or the first release fallback. */
    async publish(intent) {
      return publish(config, intent);
    },
    /** Emit only fixed labels, deployment IDs and the verified source metadata. */
    record(evidence) {
      writeSync(
        process.stdout.fd,
        `Owner rollout ${JSON.stringify(evidence)}\n`,
      );
    },
    /** Exercise the configured owner Access boundary and candidate before accepting it. */
    check(deployment) {
      return checkOwnerDeployment({ site, issuer, cookie }, deployment);
    },
  });
  console.log(`Verified owner release ${revision}.`);
}

if (import.meta.main) {
  try {
    await deployOwnerRelease();
  } catch (failure) {
    console.error(
      failure instanceof Error ? failure.message : "Owner release failed.",
    );
    process.exitCode = 1;
  }
}
