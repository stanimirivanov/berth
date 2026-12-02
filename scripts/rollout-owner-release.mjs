/** @typedef {"release" | "maintenance"} DeploymentKind */

/** @typedef {{id: string, revision: string, kind: DeploymentKind}} ProductionDeployment */

/**
 * Promote the release only after establishing a verified rollback anchor.
 * All checks are read-only and both deployments use the existing bindings.
 * @param {{
 *   revision: string,
 *   production: () => Promise<ProductionDeployment | null>,
 *   readOnlyProduction: () => Promise<string>,
 *   publish: (kind: DeploymentKind) => Promise<void>,
 *   check: (deployment: ProductionDeployment) => Promise<void>,
 *   restore: (deployment: ProductionDeployment) => Promise<void>,
 * }} ports
 */
export async function rollOutOwnerRelease(ports) {
  const readOnly = await ports.readOnlyProduction();
  let anchor = await ports.production();
  if (anchor === null) {
    await ports.publish("maintenance");
    anchor = await ports.production();
    if (anchor?.kind !== "maintenance" || anchor.revision !== ports.revision) {
      throw Error(
        "First-release maintenance deployment did not become active.",
      );
    }
  }
  await ports.check(anchor);
  if (anchor.kind === "release" && anchor.revision === ports.revision) return;
  if ((await ports.production())?.id !== anchor.id) {
    throw Error("Owner production changed before upload.");
  }
  let uploaded = false;
  try {
    await ports.publish("release");
    uploaded = true;
    const active = await ports.production();
    if (
      active?.kind !== "release" ||
      active.revision !== ports.revision ||
      active.id === anchor.id
    ) {
      throw Error("Tagged revision did not become active in owner production.");
    }
    await ports.check(active);
    if ((await ports.readOnlyProduction()) !== readOnly) {
      throw Error("Read-only production deployment changed during rollout.");
    }
  } catch (failure) {
    const message =
      failure instanceof Error ? failure.message : "Rollout check failed.";
    try {
      const current = await ports.production();
      if (current?.id !== anchor.id) {
        if (
          current?.kind !== "release" ||
          current.revision !== ports.revision
        ) {
          throw Error("Owner production no longer points to the candidate.");
        }
        await ports.restore(anchor);
      } else if (!uploaded) {
        throw Error(
          "Upload outcome is uncertain even though the previous deployment is currently active.",
        );
      }
      if ((await ports.production())?.id !== anchor.id) {
        throw Error("Rollback target did not become active.");
      }
      await ports.check(anchor);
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

/** Name of the HTML marker that ties the direct Setup response to its source. */
export const revisionMarker = "berth-owner-revision";

/** A rollback-safe maintenance deployment has no UI, API or storage effects. */
export const maintenanceHeader = "x-berth-owner-maintenance";

/**
 * Verify the owner identity and exact Setup page over the production Access
 * origin, with a second cookie-free request to each protected route.
 * @param {{site: string, issuer: string, cookie: string}} session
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
    !setup.headers.get("content-type")?.startsWith("text/html")
  ) {
    void setup?.body?.cancel().catch(() => undefined);
    throw Error("Owner sign-in and direct Setup check failed.");
  }
  const html = await setup.text().catch(() => "");
  if (
    !html.includes(
      `<meta name="${revisionMarker}" content="${deployment.revision}">`,
    )
  ) {
    throw Error("Direct Setup revision check failed.");
  }

  const api = await read("/api/setup", true).catch(() => undefined);
  if (
    api?.status !== 200 ||
    !api.headers.get("content-type")?.startsWith("application/json")
  ) {
    void api?.body?.cancel().catch(() => undefined);
    throw Error("Owner Setup storage check failed.");
  }
  const data = await api.json().catch(() => undefined);
  if (data?.draft !== null && data?.draft?.stage !== "started") {
    throw Error("Owner Setup storage check failed.");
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
