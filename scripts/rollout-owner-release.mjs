import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";

/**
 * An owner Pages deployment serves either the application or the empty fallback.
 * @typedef {"release" | "maintenance"} DeploymentKind
 */

/**
 * Provider identity and release metadata for a supported owner deployment.
 * @typedef {{id: string, revision: string, kind: DeploymentKind, attempt?: string}} ProductionDeployment
 */

/**
 * Unique public correlation marker and metadata for a single upload dispatch.
 * @typedef {{attempt: string, revision: string, kind: DeploymentKind}} UploadIntent
 */

/**
 * An upload intent paired with the exact ID returned by Wrangler.
 * @typedef {ProductionDeployment & UploadIntent} CandidateDeployment
 */

/**
 * Compact reconciliation records that can be retained in public Actions logs.
 * @typedef {{event: "upload-intent", anchor: ProductionDeployment | null, intent: UploadIntent}
 * | {event: "upload-receipt", candidate: CandidateDeployment}} RolloutEvidence
 */

/**
 * Owner production observation. Pending uploads make a new dispatch unsafe.
 * @typedef {{active: ProductionDeployment | null, pending: boolean}} ProductionState
 */

/**
 * Rollout effects, with read-only observation and a single dispatch per intent.
 * @typedef {{
 *   revision: string,
 *   production: () => Promise<ProductionState>,
 *   readOnlyProduction: () => Promise<string>,
 *   publish: (intent: UploadIntent) => Promise<string>,
 *   status: (candidate: CandidateDeployment) => Promise<"pending" | "deployed" | "failed">,
 *   check: (deployment: ProductionDeployment) => Promise<void>,
 *   restore: (deployment: ProductionDeployment) => Promise<void>,
 *   record: (evidence: RolloutEvidence) => void,
 * }} RolloutPorts
 */

const activationAttempts = 8;

/**
 * Wait for the tracked upload and canonical production to agree. A successful
 * build alone does not establish that the candidate is serving owner traffic.
 * @param {RolloutPorts} ports
 * @param {CandidateDeployment} candidate
 * @param {ProductionDeployment | null} anchor
 * @param {() => Promise<void>} pause
 */
async function waitForActivation(ports, candidate, anchor, pause) {
  for (let attempt = 0; attempt < activationAttempts; attempt++) {
    if (attempt > 0) await pause();
    const status = await ports.status(candidate);
    const { active } = await ports.production();
    if (active?.id !== candidate.id && active?.id !== anchor?.id)
      throw Error("Owner production changed while waiting for the candidate.");
    if (status === "failed") return false;
    if (status === "deployed" && active?.id === candidate.id) return true;
  }
  throw Error(
    "Owner deployment activation is uncertain after bounded polling. Reconcile the candidate in Pages.",
  );
}

/**
 * Write intent before upload and record the exact receipt before any further
 * external checks. The attempt marker also identifies a late upload in Pages.
 * @param {RolloutPorts} ports
 * @param {DeploymentKind} kind
 * @param {ProductionDeployment | null} anchor
 */
async function upload(ports, kind, anchor) {
  const intent = { attempt: randomUUID(), revision: ports.revision, kind };
  ports.record({ event: "upload-intent", anchor, intent });
  const id = await ports.publish(intent);
  const candidate = { ...intent, id };
  ports.record({ event: "upload-receipt", candidate });
  return candidate;
}

/**
 * Promote the release only after establishing a verified rollback anchor.
 * Never retry a mutation or roll back a deployment owned by another upload.
 * @param {RolloutPorts} ports
 * @param {() => Promise<void>} pause
 */
export async function rollOutOwnerRelease(
  ports,
  pause = () => setTimeout(2000),
) {
  const readOnly = await ports.readOnlyProduction();
  const initial = await ports.production();
  if (initial.pending)
    throw Error(
      "An owner production deployment is still pending. Reconcile it before publishing.",
    );
  let anchor = initial.active;
  if (anchor === null) {
    const maintenance = await upload(ports, "maintenance", null);
    if (!(await waitForActivation(ports, maintenance, null, pause)))
      throw Error("First-release maintenance deployment failed.");
    anchor = maintenance;
  }
  await ports.check(anchor);
  const current = await ports.production();
  if (current.active?.id !== anchor.id || current.pending) {
    throw Error(
      "Owner production changed before upload. Reconcile it before publishing.",
    );
  }
  if (anchor.kind === "release" && anchor.revision === ports.revision) return;
  /** @type {CandidateDeployment | undefined} */
  let candidate;
  let settled = false;
  try {
    candidate = await upload(ports, "release", anchor);
    if (candidate.id === anchor.id) {
      candidate = undefined;
      throw Error("Upload did not identify a new deployment.");
    }
    const activated = await waitForActivation(ports, candidate, anchor, pause);
    settled = true;
    if (!activated) throw Error("Owner release deployment failed.");
    await ports.check(candidate);
    if ((await ports.readOnlyProduction()) !== readOnly)
      throw Error("Read-only production deployment changed during rollout.");
    if ((await ports.production()).active?.id !== candidate.id)
      throw Error("Owner production changed during release verification.");
  } catch (failure) {
    const message =
      failure instanceof Error ? failure.message : "Rollout check failed.";
    try {
      const { active } = await ports.production();
      if (
        candidate &&
        active?.id === candidate.id &&
        active.attempt === candidate.attempt &&
        active.revision === candidate.revision &&
        active.kind === candidate.kind
      ) {
        await ports.restore(anchor);
      } else if (active?.id !== anchor.id) {
        throw Error(
          "Owner production no longer points to the exact candidate.",
        );
      } else if (!settled) {
        throw Error(
          "The upload may still activate. Reconcile it before publishing again.",
        );
      }
      if ((await ports.production()).active?.id !== anchor.id)
        throw Error("Rollback target did not become active.");
      await ports.check(anchor);
      if ((await ports.production()).active?.id !== anchor.id)
        throw Error("Owner production changed during rollback verification.");
    } catch (recovery) {
      const detail =
        recovery instanceof Error ? recovery.message : "Unknown failure.";
      throw Error(`${message} Rollback could not be verified. ${detail}`);
    }
    throw Error(
      `${message} Last verified owner deployment restored or retained.`,
    );
  }
}

/**
 * Read a bounded UTF-8 body. Discard failed or oversized streams without
 * exposing their contents. The originating fetch supplies the time limit.
 * @param {Response} response
 * @param {number} limit Body limit in bytes.
 */
export async function readOwnerBody(response, limit) {
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get("content-length")) > limit
  ) {
    void response.body?.cancel().catch(() => undefined);
    throw Error("Unexpected response.");
  }
  const reader = response.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => undefined);
        throw Error("Response exceeded its size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(chunks),
  );
}

/** Name of the HTML marker that ties the direct Setup response to its source. */
export const revisionMarker = "berth-owner-revision";

/** Mark the release that replaced implicit live OCI reads with held verification. */
export const heldOciMarker = "berth-owner-oci";
export const heldOciVersion = "held-v1";

/** A rollback-safe maintenance deployment has no UI, API or storage effects. */
export const maintenanceHeader = "x-berth-owner-maintenance";

/**
 * Verify the owner identity and exact Setup page over the production Access
 * origin, with a second cookie-free request to each protected route.
 * @param {{site: string, issuer: string, cookie: string, requireHeldOci?: boolean}} session
 * @param {ProductionDeployment} deployment
 * @param {typeof fetch} request
 */
export async function checkOwnerDeployment(
  session,
  deployment,
  request = fetch,
) {
  /**
   * Read from the pinned owner origin and stop at any redirect.
   * @param {string} path
   * @param {boolean} authenticated
   */
  const read = (path, authenticated) =>
    request(new URL(path, session.site), {
      cache: "no-store",
      headers: authenticated
        ? { cookie: `CF_Authorization=${session.cookie}` }
        : {},
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });

  for (const [path, name] of /** @type {const} */ ([
    ["/setup", "Setup"],
    ["/api/setup", "Setup API"],
  ])) {
    const response = await read(path, false).catch(() => undefined);
    const denied = response && signedOut(response, session.issuer);
    void response?.body?.cancel().catch(() => undefined);
    if (!denied) throw Error(`Signed-out ${name} denial check failed.`);
  }

  const setup = await read("/setup", true).catch(() => undefined);
  if (deployment.kind === "maintenance") {
    const maintenance =
      setup?.status === 503 && setup.headers.get(maintenanceHeader) === "1";
    void setup?.body?.cancel().catch(() => undefined);
    if (!maintenance) throw Error("Maintenance fallback check failed.");
    return;
  }
  if (
    setup?.status !== 200 ||
    !/^text\/html(?:\s*;|$)/i.test(setup.headers.get("content-type") ?? "")
  ) {
    void setup?.body?.cancel().catch(() => undefined);
    throw Error("Owner sign-in and direct Setup check failed.");
  }
  const html = await readOwnerBody(setup, 64 * 1024).catch(() => "");
  if (
    !html.includes(
      `<meta name="${revisionMarker}" content="${deployment.revision}">`,
    )
  ) {
    throw Error("Direct Setup revision check failed.");
  }

  if (
    session.requireHeldOci &&
    !html.includes(`<meta name="${heldOciMarker}" content="${heldOciVersion}">`)
  ) {
    throw Error("Held OCI Setup capability is missing from this deployment.");
  }

  const asset =
    /<script src="(\/?main-[A-Z0-9]{8}\.js)" type="module"><\/script>/.exec(
      html,
    )?.[1];
  if (!asset || !html.includes("<berth-app></berth-app>"))
    throw Error("Direct Setup application shell check failed.");
  const script = await read(`/${asset.replace(/^\//, "")}`, true).catch(
    () => undefined,
  );
  if (
    script?.status !== 200 ||
    !/^(?:text|application)\/javascript(?:\s*;|$)/i.test(
      script.headers.get("content-type") ?? "",
    )
  ) {
    void script?.body?.cancel().catch(() => undefined);
    throw Error("Direct Setup module check failed.");
  }
  if (!(await readOwnerBody(script, 512 * 1024).catch(() => "")))
    throw Error("Direct Setup module check failed.");

  const api = await read("/api/setup", true).catch(() => undefined);
  if (
    api?.status !== 200 ||
    !/^application\/json(?:\s*;|$)/i.test(api.headers.get("content-type") ?? "")
  ) {
    void api?.body?.cancel().catch(() => undefined);
    throw Error("Owner Setup storage check failed.");
  }
  const data = await readOwnerBody(api, 1024)
    .then((body) => JSON.parse(body))
    .catch(() => undefined);
  if (
    data?.draft !== null &&
    (data?.draft?.stage !== "started" || Object.keys(data.draft).length !== 1)
  ) {
    throw Error("Owner Setup storage check failed.");
  }

  if (session.requireHeldOci) {
    // The verified release marker gates this probe because legacy GET can call OCI.
    const denied = await read("/api/setup/oci", false).catch(() => undefined);
    const protectedRoute = denied && signedOut(denied, session.issuer);
    void denied?.body?.cancel().catch(() => undefined);
    if (!protectedRoute)
      throw Error("Signed-out OCI Setup denial check failed.");

    const status = await read("/api/setup/oci", true).catch(() => undefined);
    const guarded =
      status?.ok &&
      status.headers.get("x-berth-oci-setup") === heldOciVersion &&
      status.headers.get("cache-control") === "no-store";
    void status?.body?.cancel().catch(() => undefined);
    if (!guarded) throw Error("Held OCI Setup route check failed.");
  }
}

/**
 * A gateway redirect is a denial only when its destination is the configured
 * Access team login. Neither the login page nor redirects are fetched.
 * @param {Response} response
 * @param {string} issuer
 */
function signedOut(response, issuer) {
  if (response.status === 401 || response.status === 403) return true;
  if (![302, 303, 307].includes(response.status)) return false;
  const target = URL.parse(response.headers.get("location") ?? "");
  return (
    target?.origin === issuer &&
    target.pathname.startsWith("/cdn-cgi/access/login/")
  );
}
