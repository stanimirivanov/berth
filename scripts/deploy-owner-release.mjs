import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  rollOutOwnerRelease,
} from "./rollout-owner-release.mjs";

/** @typedef {import("./rollout-owner-release.mjs").ProductionDeployment} ProductionDeployment */

/** @typedef {import("./rollout-owner-release.mjs").DeploymentKind} DeploymentKind */

/** @typedef {{ accountId: string, databaseId: string, project: string, readOnlyProject: string, site: string, token: string }} CloudflareOwnerConfig */

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const branch = "main";
const releaseMessage = "Berth owner release";
const maintenanceMessage = "Berth owner maintenance";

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
      const result = await response.json();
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
     * @returns {Promise<ProductionDeployment | null>}
     */
    async production() {
      const owner = await cloudflare(project, "GET");
      const host = new URL(site).hostname;
      if (
        owner.name !== project ||
        owner.source != null ||
        owner.production_branch !== branch ||
        (owner.subdomain !== host && !owner.domains?.includes(host))
      ) {
        throw Error(
          "Owner Pages project, production branch or Access origin did not match.",
        );
      }
      const settings = owner.deployment_configs?.production;
      if (settings?.d1_databases?.BERTH_SETUP_DB?.id !== databaseId) {
        throw Error("Owner production is missing the pinned Setup database.");
      }
      if (
        settings.fail_open !== false ||
        settings.compatibility_date?.slice(0, 10) !== pagesCompatibilityDate
      ) {
        throw Error(
          "Owner Pages production must use verified compatibility settings and fail closed.",
        );
      }
      const deployment = owner.canonical_deployment;
      if (deployment === null && owner.latest_deployment === null) return null;
      const metadata = deployment?.deployment_trigger?.metadata;
      if (
        deployment?.environment !== "production" ||
        deployment.latest_stage?.status !== "success" ||
        !uuid.test(deployment.id ?? "") ||
        metadata?.branch !== branch ||
        metadata.commit_dirty !== false ||
        !/^[0-9a-f]{40}$/.test(metadata.commit_hash ?? "") ||
        ![maintenanceMessage, releaseMessage].includes(metadata.commit_message)
      ) {
        throw Error(
          "Owner production deployment did not match a supported release or maintenance deployment.",
        );
      }
      return {
        id: deployment.id,
        revision: metadata.commit_hash,
        kind:
          metadata.commit_message === maintenanceMessage
            ? "maintenance"
            : "release",
      };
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
 * Upload only to the owner's production branch, either the validated release
 * package or a minimal maintenance response with no database access.
 * @param {CloudflareOwnerConfig} config
 * @param {string} revision
 * @param {DeploymentKind} kind
 */
function publish(config, revision, kind) {
  const maintenance = kind === "maintenance";
  const cwd = maintenance
    ? mkdtempSync(join(tmpdir(), "berth-owner-maintenance-"))
    : ownerPages;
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
    const upload = spawnSync(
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
        revision,
        "--commit-message",
        maintenance ? maintenanceMessage : releaseMessage,
        "--commit-dirty=false",
      ],
      {
        cwd,
        env: { ...environment, WRANGLER_SEND_METRICS: "false" },
        stdio: "ignore",
        timeout: 120_000,
      },
    );
    if (upload.status !== 0) throw Error(`Owner ${kind} upload failed.`);
  } finally {
    if (maintenance) rmSync(cwd, { recursive: true, force: true });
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
    async publish(kind) {
      publish(config, revision, kind);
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
