import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { expect, type Page, test } from "@playwright/test";
import { setupOciVerificationPath } from "../../../contracts/setup-oci-verification";
import {
  setupAccessBindings,
  setupAssertion,
  setupDatabase,
  setupPublicKeys,
} from "../../../tests/fixtures/setup.ts";
import {
  neonFixture,
  setupCredentialKey,
  setupNeonProvider,
} from "../../../tests/fixtures/setup-neon.ts";
import {
  ociFixture,
  setupOciLedger,
  setupOciProvider,
} from "../../../tests/fixtures/setup-oci.ts";
import type { OciSetup } from "../../contracts/setup-oci";

import { expectNoAxeViolations } from "../axe";

const artifact = new URL("../../dist/owner-setup/", import.meta.url);
const browser = new URL("ui/browser/", artifact);
const draftMigration = new URL("sql/setup-draft.sql", artifact);
const neonMigration = new URL("sql/setup-neon.sql", artifact);
const ociMigration = new URL("sql/setup-oci.sql", artifact);
const ociVerificationMigration = new URL(
  "sql/setup-oci-verification.sql",
  artifact,
);
const targetMigration = new URL("sql/setup-target.sql", artifact);

/** Enter the synthetic OCI signing key for a fresh connection. */
async function enterOciCredential(page: Page, initial = ociFixture.initial) {
  const tenancy = page.getByLabel("OCI tenancy OCID", { exact: true });
  const region = page.getByLabel("OCI home region", { exact: true });
  if (await tenancy.isEditable()) {
    await tenancy.fill(initial.tenancyId);
    await region.fill(initial.region);
  } else {
    await expect(tenancy).toHaveValue(initial.tenancyId);
    await expect(region).toHaveValue(initial.region);
  }
  await page.getByLabel("OCI user OCID", { exact: true }).fill(initial.userId);
  await page
    .getByLabel("OCI API key fingerprint", { exact: true })
    .fill(initial.fingerprint);
  await page.getByLabel("OCI RSA private key", { exact: true }).setInputFiles({
    name: "synthetic.pem",
    mimeType: "application/x-pem-file",
    buffer: Buffer.from(initial.privateKey),
  });
}

/** Mount the staged routes against a synthetic Access application and local SQLite. */
async function serveSetup(seeded: boolean, activation?: typeof fetch) {
  const [
    { onRequest: setupPage },
    { onRequest: setupApi },
    { onRequest: neonApi },
    { onRequest: ociApi },
    { onRequest: readinessApi },
  ]: [
    typeof import("../../functions/setup"),
    typeof import("../../functions/api/setup"),
    typeof import("../../functions/api/setup/neon"),
    typeof import("../../functions/api/setup/oci"),
    typeof import("../../functions/api/setup/readiness"),
  ] = await Promise.all([
    import(new URL("ui/functions/setup.ts", artifact).href),
    import(new URL("ui/functions/api/setup.ts", artifact).href),
    import(new URL("ui/functions/api/setup/neon.ts", artifact).href),
    import(new URL("ui/functions/api/setup/oci.ts", artifact).href),
    import(new URL("ui/functions/api/setup/readiness.ts", artifact).href),
  ]);
  const { db, binding } = setupDatabase(
    ":memory:",
    (await readFile(draftMigration, "utf8")) +
      (await readFile(neonMigration, "utf8")) +
      (await readFile(ociMigration, "utf8")) +
      (await readFile(ociVerificationMigration, "utf8")) +
      (await readFile(targetMigration, "utf8")),
  );
  if (seeded) {
    db.exec(
      "INSERT INTO berth_setup_draft (slot, stage) VALUES (1, 'started')",
    );
  }
  const env = {
    ...setupAccessBindings,
    BERTH_SETUP_DB: binding,
    BERTH_SETUP_CREDENTIAL_KEY: setupCredentialKey(),
    BERTH_SETUP_PAGES_ACCOUNT_ID: ociFixture.pages.accountId,
    BERTH_SETUP_PAGES_ORIGIN: ociFixture.pages.origin,
    BERTH_SETUP_OPERATIONS_ORIGIN: "https://managed.berth.example",
    BERTH_SETUP_TARGET_ORIGIN: "https://managed.compute.example.neon.tech",
    BERTH_SETUP_TARGET_TOKEN: "t".repeat(40),
  };
  const neon = setupNeonProvider();
  const oci = setupOciProvider();
  const ledger = setupOciLedger();
  /** Intercept only fixed server-to-server managed bridge routes. */
  const withActivation =
    (provider: typeof fetch): typeof fetch =>
    (target, options) => {
      const url = new URL(String(target));
      if (url.pathname === setupOciVerificationPath) {
        return ledger.fetch(target, options);
      }
      if (
        url.pathname === "/api/setup-target" ||
        url.pathname === "/api/setup-target/readiness"
      ) {
        if (activation) {
          return activation(target, options);
        }
        const revision =
          url.searchParams.get("provider") === "oci" ? ledger.revision() : null;
        return Promise.resolve(
          Response.json({ authority: ledger.authority, revision }),
        );
      }
      return provider(target, options);
    };
  /** Direct each readiness read to its existing synthetic provider. */
  const readinessUpstream: typeof fetch = withActivation((target, options) => {
    const host = new URL(String(target)).hostname;
    return host.endsWith(".oraclecloud.com")
      ? oci.fetch(target, options)
      : neon.fetch(target, options);
  });
  const policyFile = await readFile(new URL("_headers", browser), "utf8");
  const policy = /^ {2}Content-Security-Policy: (.+)$/m.exec(policyFile)?.[1];
  if (!policy) {
    throw Error("Expected CSP in the staged browser build");
  }

  const server = createServer(async (incoming, outgoing) => {
    try {
      const url = new URL(
        incoming.url ?? "/",
        `http://${incoming.headers.host}`,
      );
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (typeof value === "string") {
          headers.set(name, value);
        }
      }
      const chunks = [];
      for await (const chunk of incoming) {
        chunks.push(Buffer.from(chunk));
      }
      // The loopback server stands in for the verified HTTPS Pages origin.
      const ociRoute = url.pathname === "/api/setup/oci";
      const readinessRoute = url.pathname === "/api/setup/readiness";
      const requestUrl = ociRoute
        ? new URL(url.pathname + url.search, ociFixture.pages.origin)
        : url;
      if (ociRoute && headers.get("origin") === url.origin) {
        headers.set("origin", requestUrl.origin);
      }
      const request = new Request(requestUrl, {
        method: incoming.method ?? "GET",
        headers,
        ...(chunks.length ? { body: Buffer.concat(chunks).toString() } : {}),
      });
      if (
        url.pathname === "/setup" ||
        url.pathname === "/api/setup" ||
        url.pathname === "/api/setup/neon" ||
        ociRoute ||
        readinessRoute
      ) {
        const fetchSetupAsset = async (assetRequest: Request) => {
          const assetUrl = new URL(assetRequest.url);
          if (
            assetUrl.origin !== url.origin ||
            assetUrl.pathname !== "/setup"
          ) {
            return new Response(null, { status: 404 });
          }
          return new Response(
            await readFile(new URL("setup.html", browser), "utf8"),
            {
              headers: {
                "content-type": "text/html",
                "content-security-policy": policy,
              },
            },
          );
        };
        const response =
          url.pathname === "/setup"
            ? await setupPage(
                {
                  request,
                  env: { ...env, ASSETS: { fetch: fetchSetupAsset } },
                },
                setupPublicKeys,
              )
            : url.pathname === "/api/setup"
              ? await setupApi({ request, env }, setupPublicKeys)
              : readinessRoute
                ? await readinessApi({ request, env }, readinessUpstream)
                : ociRoute
                  ? await ociApi({ request, env }, withActivation(oci.fetch))
                  : await neonApi({ request, env }, withActivation(neon.fetch));
        outgoing.writeHead(
          response.status,
          Object.fromEntries(response.headers),
        );
        outgoing.end(await response.text());
        return;
      }
      const asset =
        /^\/([\w.-]+\.(js|css|ico)|setup-help-images\/[\w-]+\.(png))$/.exec(
          url.pathname,
        );
      const extension = asset?.[2] ?? asset?.[3];
      if (asset?.[1] && extension) {
        outgoing.setHeader(
          "content-type",
          {
            js: "text/javascript",
            css: "text/css",
            ico: "image/x-icon",
            png: "image/png",
          }[extension] ?? "application/octet-stream",
        );
        outgoing.end(await readFile(new URL(asset[1], browser)));
        return;
      }
      outgoing.writeHead(404).end();
    } catch (error) {
      outgoing.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw Error("Expected a loopback port");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    neon,
    oci,
    ledger,
    stop: () => {
      server.closeAllConnections();
      server.close();
      db.close();
    },
  };
}

test("the owner starts Setup from a direct link and resumes after reload", async ({
  page,
}) => {
  const app = await serveSetup(false);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    expect((await page.goto(`${app.origin}/setup`))?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Setup", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("No setup draft saved.")).toBeVisible();
    await page.getByRole("button", { name: "Start setup" }).click();
    await expect(page.getByText("Setup draft saved.")).toBeVisible();
    await page.reload();
    await expect(page.getByText("Setup draft saved.")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Neon connection" }),
    ).toBeVisible();
  } finally {
    app.stop();
  }
});

test("a fresh owner can open Setup Help and reach a Neon field's help by keyboard", async ({
  page,
}) => {
  const app = await serveSetup(false);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    const help = page.getByRole("link", { name: "Setup Help", exact: true });
    await page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("link", { name: "Setup", exact: true })
      .focus();
    await page.keyboard.press("Tab");
    await expect(help).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Setup Help" }),
    ).toBeFocused();
    await page.getByRole("button", { name: "Start setup" }).click();

    const key = page.getByLabel("Neon API key", { exact: true });
    await expect(key).toHaveAccessibleDescription(/project-scoped API key/);
    const neonHelp = page.getByRole("link", {
      name: "Help with a Neon API key",
    });
    await neonHelp.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${app.origin}/setup#help-connect-neon`);
    await expect(
      page.getByRole("heading", { name: "Connect Neon", exact: true }),
    ).toBeFocused();
    await page
      .getByRole("link", { name: "Back to Neon connection" })
      .first()
      .click();
    await expect(
      page.getByRole("heading", { name: "Neon connection" }),
    ).toBeFocused();
  } finally {
    app.stop();
  }
});

test("staged Setup Help shows redacted examples with accessible alternatives at mobile width", async ({
  page,
}) => {
  const app = await serveSetup(true);
  try {
    await page.setViewportSize({ width: 360, height: 800 });
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup#help-connect-oci`);
    await expect(page.getByText("Setup draft saved.")).toBeVisible();
    const help = page.getByRole("region", { name: "Setup Help" });
    for (const [description, caption] of [
      [
        /Neon project and branch selectors/,
        /Project and branch names are redacted/,
      ],
      [
        /OCI connection form/,
        /Account details and the key filename are redacted/,
      ],
    ] as const) {
      const screenshot = help.getByRole("img", { name: description });
      await expect(screenshot).toBeVisible();
      await expect
        .poll(() =>
          screenshot.evaluate((img: HTMLImageElement) => img.naturalWidth),
        )
        .toBeGreaterThan(0);
      await expect(help.getByText(caption)).toBeVisible();
    }
    const width = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(width).toBeLessThanOrEqual(360);
    await expectNoAxeViolations(page);
  } finally {
    app.stop();
  }
});

test("the owner opens a seeded Setup draft in a fresh browser session", async ({
  page,
}) => {
  const app = await serveSetup(true);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await expect(page.getByText("Setup draft saved.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Start setup" })).toHaveCount(
      0,
    );
  } finally {
    app.stop();
  }
});

test("a signed-out browser cannot open Setup or access its saved draft", async ({
  page,
  request,
}) => {
  const app = await serveSetup(true);
  try {
    expect((await page.goto(`${app.origin}/setup`))?.status()).toBe(401);
    await expect(page.getByText("Owner sign-in required.")).toBeVisible();
    const directHelp = await page.context().newPage();
    expect(
      (
        await directHelp.goto(`${app.origin}/setup#help-connect-neon`)
      )?.status(),
    ).toBe(401);
    await expect(
      directHelp.getByRole("heading", { name: "Setup Help" }),
    ).toHaveCount(0);
    const url = `${app.origin}/api/setup`;
    const read = await request.get(url);
    const save = await request.put(url, {
      headers: { origin: app.origin },
      data: { stage: "started" },
    });
    expect(read.status()).toBe(401);
    expect(save.status()).toBe(401);
    expect(await read.json()).toEqual({ error: "unauthorized" });
    expect(await save.json()).toEqual({ error: "unauthorized" });
  } finally {
    app.stop();
  }
});

test("the Setup artifact stages its browser route, API, and migration", async () => {
  const routes = await readFile(
    new URL("ui/browser/_routes.json", artifact),
    "utf8",
  );
  expect(JSON.parse(routes)).toEqual({
    version: 1,
    include: [
      "/setup",
      "/api/setup",
      "/api/setup/neon",
      "/api/setup/oci",
      "/api/setup/readiness",
    ],
    exclude: [],
  });
  for (const file of [
    "ui/functions/setup.ts",
    "ui/functions/api/setup.ts",
    "sql/setup-draft.sql",
    "sql/setup-neon.sql",
    "sql/setup-oci.sql",
    "sql/setup-oci-verification.sql",
    "sql/setup-target.sql",
    "ui/functions/api/setup/neon.ts",
    "ui/functions/api/setup/oci.ts",
  ]) {
    expect(await readFile(new URL(file, artifact), "utf8")).not.toHaveLength(0);
  }
});

test("the owner selects a Neon branch by name and reconnects it after access expires", async ({
  page,
}) => {
  const app = await serveSetup(true);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    const key = page.getByLabel("Neon API key", { exact: true });
    await expect(
      page.getByRole("link", { name: "Create a project-scoped API key" }),
    ).toHaveAttribute(
      "href",
      "https://neon.com/docs/manage/api-keys#create-project-scoped-organization-api-keys",
    );
    app.neon.listProjects = () =>
      Response.json({ message: "org_id is required" }, { status: 400 });
    const connect = page.getByRole("button", { name: "Connect Neon" });
    await key.fill(neonFixture.initial);
    await connect.click();
    await expect(page.getByRole("alert")).toHaveText(
      "Neon requires an organization ID for this key. Create a project-scoped API key in your Neon organization.",
    );
    app.neon.listProjects = undefined;
    await key.fill(neonFixture.initial);
    await connect.click();
    await expect(key).toHaveValue("");
    const project = page.getByLabel("Neon project", { exact: true });
    const branch = page.getByLabel("Neon branch", { exact: true });
    await project.selectOption({ label: neonFixture.project.name });
    await branch.selectOption({ label: neonFixture.branch.name });
    await expect(branch).toHaveAccessibleDescription(/read-write compute/);
    await page
      .getByRole("link", { name: "Help choosing a Neon branch" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Choose a Neon project and branch" }),
    ).toBeFocused();
    await expect(project).toHaveValue(neonFixture.project.id);
    await expect(branch).toHaveValue(neonFixture.branch.id);
    await page.getByRole("button", { name: "Save Neon branch" }).click();
    await expect(
      page.getByText(neonFixture.branch.name, { exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByText(neonFixture.project.name, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(neonFixture.branch.name, { exact: true }),
    ).toBeVisible();

    app.neon.revoked = true;
    await page.reload();
    await expect(
      page.getByText("Reconnect to verify access to the saved Neon branch."),
    ).toBeVisible();
    await expect(
      page.getByText(neonFixture.branch.name, { exact: true }),
    ).toBeVisible();
    const reconnectHelp = page.getByRole("link", {
      name: "Help reconnecting Neon",
    });
    await reconnectHelp.focus();
    await page.keyboard.press("Enter");
    const reconnectStep = page.getByRole("heading", { name: "Reconnect Neon" });
    await expect(reconnectStep).toBeFocused();
    await page.reload();
    await expect(page.getByText("Setup draft saved.")).toBeVisible();
    await expect(reconnectStep).toBeFocused();
    await expect(reconnectStep).toBeInViewport();
    const reconnect = page.getByRole("button", { name: "Reconnect Neon" });
    await key.fill(neonFixture.rejected);
    await reconnect.click();
    await expect(page.getByText("Neon rejected this API key.")).toBeVisible();
    await key.fill(neonFixture.wrongProject);
    await reconnect.click();
    await expect(
      page.getByText(
        "This API key cannot access the requested Neon project or branch.",
      ),
    ).toBeVisible();
    await key.fill(neonFixture.replacement);
    await reconnect.click();
    await expect(
      page.getByText("Neon branch saved and access verified."),
    ).toBeVisible();
    await expect(
      page.getByText(neonFixture.branch.name, { exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Neon project", { exact: true })).toHaveCount(
      0,
    );
  } finally {
    app.stop();
  }
});

type SetupBrowser = Awaited<ReturnType<typeof serveSetup>>;

/** Represent the administrator authorizing the precise opaque draft displayed in the browser. */
async function authorizeOci(page: Page, app: SetupBrowser) {
  const request = await page.request.get(`${app.origin}/api/setup/oci`);
  expect(request.ok()).toBe(true);
  const status = (await request.json()) as OciSetup;
  if (!status.draft) {
    throw new Error("Missing browser OCI draft");
  }
  const window = app.ledger.authorize(status.draft);
  await page.getByRole("button", { name: "Refresh OCI status" }).click();
  await expect(page.getByText("Verification window open.")).toBeVisible();
  return window;
}

/** Stage first selection before representing the owner's separate drain and activation. */
async function connectOci(page: Page, app: SetupBrowser) {
  await enterOciCredential(page);
  await page.getByRole("button", { name: "Save OCI draft" }).click();
  await expect(
    page.getByText("Awaiting an owner-authorized held window."),
  ).toBeVisible();
  const window = await authorizeOci(page, app);
  await page.getByRole("button", { name: "Discover OCI compartments" }).click();
  await page
    .getByLabel("OCI compartment", { exact: true })
    .selectOption(ociFixture.target.compartment.id);
  await page
    .getByRole("button", { name: "Verify and stage OCI target" })
    .click();
  await expect(
    page.getByText(
      "Verified. Complete owner drain and re-attestation before activation.",
      { exact: true },
    ),
  ).toBeVisible();
  app.ledger.reopen(window);
  await page.getByRole("button", { name: "Refresh OCI status" }).click();
  await page.getByRole("button", { name: "Activate OCI draft" }).click();
  await expect(
    page.getByText("Verification applied to the saved OCI connection."),
  ).toBeVisible();
}

test("the owner resumes both saved providers and reconnects OCI after its key is revoked", async ({
  page,
}) => {
  const app = await serveSetup(false);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await page.getByRole("button", { name: "Start setup" }).click();
    await page
      .getByLabel("Neon API key", { exact: true })
      .fill(neonFixture.initial);
    await page.getByRole("button", { name: "Connect Neon" }).click();
    await page
      .getByLabel("Neon project", { exact: true })
      .selectOption({ label: neonFixture.project.name });
    await page
      .getByLabel("Neon branch", { exact: true })
      .selectOption({ label: neonFixture.branch.name });
    await page.getByRole("button", { name: "Save Neon branch" }).click();
    await expect(
      page.getByText("Neon branch saved and access verified."),
    ).toBeVisible();
    await connectOci(page, app);
    const panel = page.locator("berth-setup-oci-panel");
    const verified = await panel
      .locator("time")
      .first()
      .getAttribute("datetime");
    const calls = app.oci.requests.length;
    app.oci.revoked = true;
    await page.reload();
    await expect(
      page.getByText("Neon branch saved and access verified."),
    ).toBeVisible();
    await expect(panel.locator("time").first()).toHaveAttribute(
      "datetime",
      verified ?? "",
    );
    expect(app.oci.requests).toHaveLength(calls);
    await panel
      .getByRole("button", { name: "Prepare saved-key verification" })
      .click();
    await expect(
      page.getByText("Awaiting an owner-authorized held window."),
    ).toBeVisible();
    await authorizeOci(page, app);
    await panel.getByRole("button", { name: "Verify saved OCI key" }).click();
    await expect(panel.getByRole("alert")).toContainText(
      "OCI could not authenticate",
    );
    await panel.getByRole("button", { name: "Reconnect OCI" }).click();
    await enterOciCredential(page, ociFixture.replacement);
    await panel.getByRole("button", { name: "Save OCI draft" }).click();
    await expect(
      page.getByText("Awaiting an owner-authorized held window."),
    ).toBeVisible();
    const reconnect = await authorizeOci(page, app);
    await panel
      .getByRole("button", { name: "Verify and stage OCI key" })
      .click();
    await expect(
      page.getByText(
        "Verified. Complete owner drain and re-attestation before activation.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(panel.locator("time").first()).toHaveAttribute(
      "datetime",
      verified ?? "",
    );
    app.ledger.reopen(reconnect);
    await panel.getByRole("button", { name: "Refresh OCI status" }).click();
    await panel.getByRole("button", { name: "Activate OCI draft" }).click();
    await expect(panel.locator("time").first()).toHaveAttribute(
      "datetime",
      reconnect.verifiedAt ?? "",
    );
    await expect(
      page.getByText("Neon branch saved and access verified."),
    ).toBeVisible();
    await expectNoAxeViolations(page);
  } finally {
    app.stop();
  }
});

test("OCI Setup clears the visible scope and credential fields when owner access expires", async ({
  page,
}) => {
  const app = await serveSetup(true);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await connectOci(page, app);
    const panel = page.locator("berth-setup-oci-panel");
    await panel.getByRole("button", { name: "Rotate OCI key" }).click();
    await expect(
      panel.getByLabel("OCI RSA private key", { exact: true }),
    ).toBeVisible();
    await page.context().setExtraHTTPHeaders({});
    await panel.getByRole("button", { name: "Refresh OCI status" }).click();
    await expect(panel.getByRole("alert")).toContainText(
      "Owner sign-in required",
    );
    await expect(
      panel.getByLabel("OCI RSA private key", { exact: true }),
    ).toHaveCount(0);
    await expect(
      panel.getByText(ociFixture.target.compartment.name, { exact: true }),
    ).toHaveCount(0);
  } finally {
    app.stop();
  }
});

test("OCI Setup distinguishes settled failure, unknown outcome and an owner seal after refresh", async ({
  page,
}) => {
  const app = await serveSetup(true);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await enterOciCredential(page);
    await page.getByRole("button", { name: "Save OCI draft" }).click();
    await expect(
      page.getByText("Awaiting an owner-authorized held window."),
    ).toBeVisible();
    const discover = page.getByRole("button", {
      name: "Discover OCI compartments",
    });
    const refresh = page.getByRole("button", { name: "Refresh OCI status" });
    const panel = page.locator("berth-setup-oci-panel");
    await authorizeOci(page, app);
    app.oci.homeRegion = "us-ashburn-1";
    await discover.click();
    await expect(panel.getByRole("alert")).toContainText(
      "OCI could not confirm",
    );
    await refresh.click();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(
      panel.getByText(
        "An OCI verification step failed. Authorize a fresh held window to try again.",
      ),
    ).toBeVisible();
    await expect(discover).toHaveCount(0);

    await authorizeOci(page, app);
    app.oci.qualified = false;
    await discover.click();
    await expect(panel.getByRole("alert")).toBeVisible();
    await refresh.click();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(
      panel.getByText(
        "An OCI read has an unknown outcome. Reconcile the possible request before reopening managed activity.",
      ),
    ).toBeVisible();
    await expect(discover).toHaveCount(0);

    await authorizeOci(page, app);
    await panel.getByRole("button", { name: "Seal OCI window" }).click();
    await expect(
      panel.getByText("Verification window sealed without successful proof."),
    ).toBeVisible();
  } finally {
    app.stop();
  }
});

test("the owner can search by exact OCI compartment name when the initial choices are incomplete", async ({
  page,
}) => {
  const app = await serveSetup(true);
  app.oci.largeCompartmentList = true;
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await enterOciCredential(page);
    await page.getByRole("button", { name: "Save OCI draft" }).click();
    await expect(
      page.getByText("Awaiting an owner-authorized held window."),
    ).toBeVisible();
    const window = await authorizeOci(page, app);
    await page
      .getByRole("button", { name: "Discover OCI compartments" })
      .click();
    const compartment = page.getByLabel("OCI compartment", { exact: true });
    await compartment.selectOption(ociFixture.otherCompartment.id);
    const name = page.getByLabel("Exact OCI compartment name", { exact: true });
    await expect(name).toHaveAccessibleDescription(/exact compartment name/);
    await name.fill(ociFixture.target.compartment.name);
    await page.getByRole("button", { name: "Find OCI compartment" }).click();
    await compartment.selectOption(ociFixture.target.compartment.id);
    await expect(name).toHaveCount(0);
    await page
      .getByRole("button", { name: "Verify and stage OCI target" })
      .click();
    await expect(
      page.getByText(
        "Verified. Complete owner drain and re-attestation before activation.",
        { exact: true },
      ),
    ).toBeVisible();
    app.ledger.reopen(window);
    await page.getByRole("button", { name: "Refresh OCI status" }).click();
    await page.getByRole("button", { name: "Activate OCI draft" }).click();
    await expect(
      page.getByText("Verification applied to the saved OCI connection."),
    ).toBeVisible();
    expect(app.ledger.dispatches).toEqual([
      "discovery-namespace",
      "search-namespace",
      "verify-namespace",
      "verify-buckets",
    ]);
  } finally {
    app.stop();
  }
});

test("Neon replacement help follows rejected credentials and failed branch discovery", async ({
  page,
}) => {
  const app = await serveSetup(true);
  const key = page.getByLabel("Neon API key", { exact: true });
  const project = page.getByLabel("Neon project", { exact: true });
  const neon = page
    .getByRole("heading", { name: "Neon connection" })
    .locator("..");
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await key.fill(neonFixture.initial);
    await neon.getByRole("button", { name: "Connect Neon" }).click();
    await project.selectOption({ label: neonFixture.project.name });
    await page
      .getByLabel("Neon branch", { exact: true })
      .selectOption({ label: neonFixture.branch.name });
    await neon.getByRole("button", { name: "Save Neon branch" }).click();
    await neon.getByRole("button", { name: "Change Neon target" }).click();

    const find = neon.getByRole("button", { name: "Find Neon targets" });
    await key.fill(neonFixture.rejected);
    await find.click();
    await expect(neon.getByRole("alert")).toHaveText(
      "Neon rejected this API key.",
    );
    await neon
      .getByRole("link", { name: "Help with this Neon API key" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Connect Neon", exact: true }),
    ).toBeFocused();

    await key.fill(neonFixture.wrongProject);
    await find.click();
    await project.selectOption({ label: neonFixture.otherProject.name });
    await expect(neon.getByRole("alert")).toContainText(
      "cannot access the requested Neon project or branch",
    );
    await neon
      .getByRole("link", { name: "Help with Neon project and branch access" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Choose a Neon project and branch" }),
    ).toBeFocused();
    await expect(neon.locator("dd").last()).toHaveText(neonFixture.branch.name);
  } finally {
    app.stop();
  }
});

test("OCI Help follows compartment failures and rejected replacement keys", async ({
  page,
}) => {
  const app = await serveSetup(true);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await connectOci(page, app);
    const panel = page.locator("berth-setup-oci-panel");
    await panel.getByRole("button", { name: "Change OCI target" }).click();
    await enterOciCredential(page, ociFixture.replacement);
    await panel.getByRole("button", { name: "Save OCI draft" }).click();
    await expect(
      page.getByText("Awaiting an owner-authorized held window."),
    ).toBeVisible();
    await authorizeOci(page, app);
    await panel
      .getByRole("button", { name: "Discover OCI compartments" })
      .click();
    await panel
      .getByLabel("OCI compartment", { exact: true })
      .selectOption(ociFixture.target.compartment.id);
    app.oci.compartmentAvailable = false;
    await panel
      .getByRole("button", { name: "Verify and stage OCI target" })
      .click();
    await expect(panel.getByRole("alert")).toContainText(
      "cannot verify access to the selected compartment",
    );
    await panel
      .getByRole("link", { name: "Help restoring OCI access" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Reconnect OCI", exact: true }),
    ).toBeFocused();
    app.oci.revoked = true;
    await panel.getByRole("button", { name: "Rotate OCI key" }).click();
    await enterOciCredential(page);
    await panel.getByRole("button", { name: "Save OCI draft" }).click();
    await expect(
      page.getByText("Awaiting an owner-authorized held window."),
    ).toBeVisible();
    await authorizeOci(page, app);
    await panel
      .getByRole("button", { name: "Verify and stage OCI key" })
      .click();
    await expect(panel.getByRole("alert")).toContainText(
      "OCI could not authenticate",
    );
  } finally {
    app.stop();
  }
});

test("the owner keeps the current target while queued and unresolved work blocks a verified replacement", async ({
  page,
}) => {
  let blocker:
    | "active-operation"
    | "unresolved-write"
    | "setup-changed"
    | undefined;
  let authority = "a".repeat(64);
  let revision: string | null = null;
  const app = await serveSetup(true, async (target, options) => {
    const url = new URL(String(target));
    expect(url.origin).toBe("https://managed.compute.example.neon.tech");
    expect(new Headers(options?.headers).get("authorization")).toBe(
      `Bearer ${"t".repeat(40)}`,
    );
    if (options?.method === "GET") {
      return Response.json({
        authority,
        revision: url.searchParams.get("provider") === "neon" ? revision : null,
      });
    }
    expect(options?.method).toBe("PUT");
    const candidate = JSON.parse(String(options?.body)) as {
      provider: string;
      previous: string | null;
      revision: string;
    };
    expect(candidate).toEqual({
      provider: "neon",
      authority,
      previous: revision,
      revision: expect.any(String),
    });
    if (blocker) {
      return Response.json({ kind: blocker });
    }
    revision = candidate.revision;
    return Response.json({ error: "unavailable" }, { status: 503 });
  });
  const neon = page
    .getByRole("heading", { name: "Neon connection" })
    .locator("..");
  const key = page.getByLabel("Neon API key", { exact: true });
  const selectProject = page.getByLabel("Neon project", { exact: true });
  const selectBranch = page.getByLabel("Neon branch", { exact: true });
  const activate = page.getByRole("button", { name: "Activate Neon branch" });

  /** Prepare a branch using the current key supplied to the replacement form. */
  async function prepare(credential: string) {
    await page.getByRole("button", { name: "Change Neon target" }).click();
    await key.fill(credential);
    await page.getByRole("button", { name: "Find Neon targets" }).click();
    await selectProject.selectOption({ label: neonFixture.project.name });
    await selectBranch.selectOption({ label: neonFixture.main.name });
  }

  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await key.fill(neonFixture.initial);
    await page.getByRole("button", { name: "Connect Neon" }).click();
    await selectProject.selectOption({ label: neonFixture.project.name });
    await selectBranch.selectOption({ label: neonFixture.branch.name });
    await page.getByRole("button", { name: "Save Neon branch" }).click();
    await expect(neon.locator("dd").last()).toHaveText(neonFixture.branch.name);

    blocker = "active-operation";
    await prepare(neonFixture.initial);
    await activate.click();
    await expect(neon.getByRole("alert")).toContainText(
      "operation is still active",
    );
    await expect(neon.locator("dd").last()).toHaveText(neonFixture.branch.name);
    const activationHelp = neon.getByRole("link", {
      name: "Help with blocked Neon activation",
    });
    await activationHelp.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Change a saved target" }),
    ).toBeFocused();
    await expect(selectBranch).toHaveValue(neonFixture.main.id);
    await page
      .getByRole("button", { name: "Keep current Neon target" })
      .click();

    app.neon.branchName = "Renamed trial branch";
    await page.reload();
    await expect(neon.locator("dd").last()).toHaveText("Renamed trial branch");
    app.neon.revoked = true;
    await page.reload();
    await expect(neon.locator("dd").last()).toHaveText("Renamed trial branch");
    await key.fill(neonFixture.replacement);
    await page.getByRole("button", { name: "Reconnect Neon" }).click();
    await expect(
      neon.getByText("Neon branch saved and access verified."),
    ).toBeVisible();
    await expect(neon.locator("dd").last()).toHaveText("Renamed trial branch");

    blocker = "unresolved-write";
    await prepare(neonFixture.replacement);
    await activate.click();
    await expect(neon.getByRole("alert")).toContainText(
      "provider write still needs reconciliation",
    );
    await expect(neon.locator("dd").last()).toHaveText("Renamed trial branch");

    blocker = "setup-changed";
    await activate.click();
    await expect(neon.getByRole("alert")).toContainText("Neon Setup changed");
    await expect(activationHelp).toHaveAttribute(
      "href",
      "/setup#help-change-target",
    );

    blocker = undefined;
    await activate.click();
    await expect(neon.getByRole("alert")).toContainText(
      "could not verify the operation state",
    );
    await expect(neon.locator("dd").last()).toHaveText("Renamed trial branch");
    await page.reload();
    await expect(
      neon.getByText(neonFixture.main.name, { exact: true }),
    ).toBeVisible();
    await expect(
      neon.getByText("Renamed trial branch", { exact: true }),
    ).toHaveCount(0);

    const activeRevision = revision;
    authority = "b".repeat(64);
    revision = null;
    await page.reload();
    await expect(neon.getByRole("alert")).toContainText(
      "could not verify the operation state",
    );
    await expect(neon.locator("dd")).toHaveCount(0);

    authority = "a".repeat(64);
    revision = activeRevision;
    await page.reload();
    await expect(neon.locator("dd").last()).toHaveText(neonFixture.main.name);
  } finally {
    app.stop();
  }
});

test("the owner can rotate the active OCI key and activate a separately verified compartment", async ({
  page,
}) => {
  const app = await serveSetup(true);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await connectOci(page, app);
    const currentRevision = app.ledger.revision();
    const panel = page.locator("berth-setup-oci-panel");
    const saved = panel.locator("dl").first().locator("dd").nth(2);
    const lastVerified = panel.locator("time").first();
    const initialTime = await lastVerified.getAttribute("datetime");
    await panel.getByRole("button", { name: "Rotate OCI key" }).click();
    await enterOciCredential(page, ociFixture.replacement);
    await panel.getByRole("button", { name: "Save OCI draft" }).click();
    await expect(
      page.getByText("Awaiting an owner-authorized held window."),
    ).toBeVisible();
    const rotation = await authorizeOci(page, app);
    await panel
      .getByRole("button", { name: "Verify and stage OCI key" })
      .click();
    await expect(
      page.getByText(
        "Verified. Complete owner drain and re-attestation before activation.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(lastVerified).toHaveAttribute("datetime", initialTime ?? "");
    app.ledger.reopen(rotation);
    await panel.getByRole("button", { name: "Refresh OCI status" }).click();
    await panel.getByRole("button", { name: "Activate OCI draft" }).click();
    await expect(lastVerified).toHaveAttribute(
      "datetime",
      rotation.verifiedAt ?? "",
    );
    expect(app.ledger.revision()).toBe(currentRevision);
    await panel.getByRole("button", { name: "Change OCI target" }).click();
    await enterOciCredential(page, ociFixture.replacement);
    await panel.getByRole("button", { name: "Save OCI draft" }).click();
    await expect(
      page.getByText("Awaiting an owner-authorized held window."),
    ).toBeVisible();
    const replacement = await authorizeOci(page, app);
    await panel
      .getByRole("button", { name: "Discover OCI compartments" })
      .click();
    await panel
      .getByLabel("OCI compartment", { exact: true })
      .selectOption(ociFixture.otherCompartment.id);
    await panel
      .getByRole("button", { name: "Verify and stage OCI target" })
      .click();
    await expect(
      page.getByText(
        "Verified. Complete owner drain and re-attestation before activation.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(saved).toHaveText(ociFixture.target.compartment.name);
    app.ledger.reopen(replacement);
    app.ledger.blocked = "active-operation";
    await panel.getByRole("button", { name: "Refresh OCI status" }).click();
    await panel.getByRole("button", { name: "Activate OCI draft" }).click();
    await expect(panel.getByRole("alert")).toContainText(/operation/);
    await expect(saved).toHaveText(ociFixture.target.compartment.name);
    const reads = app.oci.requests.length;
    app.ledger.blocked = null;
    await panel.getByRole("button", { name: "Activate OCI draft" }).click();
    await expect(saved).toHaveText(ociFixture.otherCompartment.name);
    expect(app.oci.requests).toHaveLength(reads);
    expect(app.ledger.revision()).toBe(replacement.id);
    await page.reload();
    await expect(saved).toHaveText(ociFixture.otherCompartment.name);
    expect(app.oci.requests).toHaveLength(reads);
  } finally {
    app.stop();
  }
});

test("Setup keeps History open when creation requires a saved provider target", async ({
  page,
}) => {
  const app = await serveSetup(false);
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    const actions = page.getByRole("region", { name: "Operation readiness" });
    await expect(
      actions.getByRole("link", { name: "Open operation history" }),
    ).toHaveAttribute("href", "https://managed.berth.example/operations", {
      timeout: 3000,
    });
    await expect(page.getByText("No setup draft saved.")).toBeVisible();
    await page.getByRole("button", { name: "Start setup" }).click();
    await actions
      .getByRole("button", { name: "Check operation readiness" })
      .click();
    await expect(
      actions.getByText("Select and save a Neon branch in Setup."),
    ).toBeVisible();
    await expect(
      actions.getByRole("link", { name: "Open operation history" }),
    ).toBeVisible();
    const blockedHelp = actions.getByRole("link", {
      name: "Help choosing a Neon target",
    });
    await blockedHelp.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Choose a Neon project and branch" }),
    ).toBeFocused();
    await expect(
      actions.getByRole("link", { name: "Review a new bucket" }),
    ).toHaveCount(0);
  } finally {
    app.stop();
  }
});

test("Setup checks the exact saved runtime targets before offering a bucket review", async ({
  page,
}) => {
  const authority = "a".repeat(64);
  let status = "target-mismatch";
  let runtimeRevision: string | null = null;
  let checks = 0;
  const checking = Promise.withResolvers<void>();
  const finishCheck = Promise.withResolvers<void>();
  const { target } = ociFixture;
  const app = await serveSetup(true, async (input, options) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/setup-target") {
      return Response.json({
        authority,
        revision:
          url.searchParams.get("provider") === "oci" ? runtimeRevision : null,
      });
    }
    expect(options?.method).toBe("POST");
    expect(new Headers(options?.headers).get("authorization")).toBe(
      `Bearer ${"t".repeat(40)}`,
    );
    expect(JSON.parse(String(options?.body))).toEqual({
      authority,
      neonRevision: null,
      ociRevision: runtimeRevision,
      writerHost: neonFixture.writerHost,
      oci: {
        tenancy: target.tenancy.id,
        region: target.region,
        namespace: target.namespace,
        compartment: target.compartment.id,
      },
    });
    checks++;
    if (checks === 3) {
      checking.resolve();
      await finishCheck.promise;
    }
    return Response.json({ status });
  });
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.clock.install();
    await page.goto(`${app.origin}/setup`);
    await page
      .getByLabel("Neon API key", { exact: true })
      .fill(neonFixture.initial);
    await page.getByRole("button", { name: "Connect Neon" }).click();
    await page
      .getByLabel("Neon project", { exact: true })
      .selectOption({ label: neonFixture.project.name });
    await page
      .getByLabel("Neon branch", { exact: true })
      .selectOption({ label: neonFixture.branch.name });
    await page.getByRole("button", { name: "Save Neon branch" }).click();
    await expect(
      page.getByText("Neon branch saved and access verified."),
    ).toBeVisible();
    await connectOci(page, app);
    runtimeRevision = app.ledger.revision();

    const actions = page.getByRole("region", { name: "Operation readiness" });
    const check = actions.getByRole("button", {
      name: "Check operation readiness",
    });
    const history = actions.getByRole("link", {
      name: "Open operation history",
    });
    const review = actions.getByRole("link", { name: "Review a new bucket" });
    const ociRequests = app.oci.requests.length;
    expect(checks).toBe(0);
    await check.click();
    await expect(
      actions.getByText(
        "Configure the managed runtime for the saved Neon branch and OCI compartment, then check again.",
      ),
    ).toBeVisible();
    await expect(history).toBeVisible();
    await expect(review).toHaveCount(0);
    await actions
      .getByRole("link", { name: "Help matching the managed runtime" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Check the managed runtime" }),
    ).toBeFocused();

    status = "confirmed";
    app.oci.revoked = true;
    await check.click();
    await expect(review).toHaveAttribute(
      "href",
      "https://managed.berth.example/#bucket-review-title",
    );
    expect(app.oci.requests).toHaveLength(ociRequests);
    expect(checks).toBe(2);

    await page.clock.fastForward(14 * 60_000);
    await expect(review).toBeVisible();
    await page.clock.fastForward(60_000);
    await expect(review).toHaveCount(0);
    await expect(history).toBeVisible();

    await check.click();
    await checking.promise;
    await page
      .getByLabel("Neon API key", { exact: true })
      .fill(neonFixture.replacement);
    await page.getByRole("button", { name: "Reconnect Neon" }).click();
    await expect(
      page.getByRole("button", { name: "Reconnect Neon" }),
    ).toBeEnabled();
    const response = page.waitForResponse(
      (candidate) =>
        new URL(candidate.url()).pathname === "/api/setup/readiness" &&
        candidate.request().method() === "POST",
    );
    finishCheck.resolve();
    await response;
    await expect(review).toHaveCount(0);
    await expect(history).toBeVisible();

    await check.click();
    await expect(review).toBeVisible();
    expect(checks).toBe(4);
    expect(app.oci.requests).toHaveLength(ociRequests);
    await page.getByRole("button", { name: "Rotate OCI key" }).click();
    await enterOciCredential(page, ociFixture.replacement);
    await page.getByRole("button", { name: "Save OCI draft" }).click();
    await expect(
      page.getByText("Awaiting an owner-authorized held window."),
    ).toBeVisible();
    const rotation = await authorizeOci(page, app);
    await page
      .getByRole("button", { name: "Verify and stage OCI key" })
      .click();
    await expect(
      page.getByText(
        "Verified. Complete owner drain and re-attestation before activation.",
        { exact: true },
      ),
    ).toBeVisible();
    app.ledger.reopen(rotation);
    await page.getByRole("button", { name: "Refresh OCI status" }).click();
    await page.getByRole("button", { name: "Activate OCI draft" }).click();
    await expect(
      page.getByText("Verification applied to the saved OCI connection."),
    ).toBeVisible();
    await expect(review).toBeVisible();
    await expect(history).toBeVisible();
  } finally {
    finishCheck.resolve();
    app.stop();
  }
});
