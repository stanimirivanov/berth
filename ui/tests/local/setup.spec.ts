import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { expect, type Page, test } from "@playwright/test";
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
  setupOciProvider,
} from "../../../tests/fixtures/setup-oci.ts";

import { expectNoAxeViolations } from "../axe";

const artifact = new URL("../../dist/owner-setup/", import.meta.url);
const browser = new URL("ui/browser/", artifact);
const draftMigration = new URL("sql/setup-draft.sql", artifact);
const neonMigration = new URL("sql/setup-neon.sql", artifact);
const ociMigration = new URL("sql/setup-oci.sql", artifact);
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
    ...(activation && {
      BERTH_SETUP_TARGET_ORIGIN: "https://managed.compute.example.neon.tech",
      BERTH_SETUP_TARGET_TOKEN: "t".repeat(40),
    }),
  };
  const neon = setupNeonProvider();
  const oci = setupOciProvider();
  /** Intercept only the server-to-server managed activation call. */
  const withActivation =
    (provider: typeof fetch): typeof fetch =>
    (target, options) => {
      if (
        activation &&
        ["/api/setup-target", "/api/setup-target/readiness"].includes(
          new URL(String(target)).pathname,
        )
      ) {
        return activation(target, options);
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

    const { replacement, target, pages } = ociFixture;
    await expect(
      page.getByText(pages.accountId, { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(pages.origin, { exact: true })).toBeVisible();
    for (const [label, guidance] of [
      ["OCI tenancy OCID", /tenancy details/],
      ["OCI home region", /home region identifier/],
      ["OCI user OCID", /signing user/],
      ["OCI API key fingerprint", /registered public key/],
      ["OCI RSA private key", /unencrypted RSA PEM/],
    ] as const) {
      await expect(
        page.getByLabel(label, { exact: true }),
      ).toHaveAccessibleDescription(guidance);
    }
    await page
      .getByRole("link", { name: "Help finding the OCI home region" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Connect OCI", exact: true }),
    ).toBeFocused();
    await enterOciCredential(page);
    const user = page.getByLabel("OCI user OCID", { exact: true });
    const fingerprint = page.getByLabel("OCI API key fingerprint", {
      exact: true,
    });
    const key = page.getByLabel("OCI RSA private key", { exact: true });
    await page.getByRole("button", { name: "Connect OCI" }).click();
    await page
      .getByLabel("OCI compartment", { exact: true })
      .selectOption({ label: target.compartment.name });
    await page.getByRole("button", { name: "Save OCI compartment" }).click();

    const neonSaved = page.getByText("Neon branch saved and access verified.");
    const ociSaved = page.getByText(
      "OCI compartment saved and access verified.",
    );
    const compartment = page.getByText(target.compartment.name, {
      exact: true,
    });
    await expect(ociSaved).toBeVisible();
    await page.reload();
    await expect(neonSaved).toBeVisible();
    await expect(ociSaved).toBeVisible();
    await expect(compartment).toBeVisible();
    await expect(
      page.getByText(target.namespace, { exact: true }),
    ).toBeVisible();

    app.oci.revoked = true;
    await page.reload();
    await expect(neonSaved).toBeVisible();
    await expect(compartment).toBeVisible();
    await expect(
      page.getByText(
        "OCI could not authenticate this request. Check the API key details and confirm the tenancy home region.",
      ),
    ).toBeVisible();
    const reconnectHelp = page.getByRole("link", {
      name: "Help reconnecting OCI",
    });
    await reconnectHelp.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Reconnect OCI", exact: true }),
    ).toBeFocused();
    await user.fill(replacement.userId);
    await fingerprint.fill(replacement.fingerprint);
    await key.setInputFiles({
      name: "synthetic.pem",
      mimeType: "application/x-pem-file",
      buffer: Buffer.from(replacement.privateKey),
    });
    await page.getByRole("button", { name: "Reconnect OCI" }).click();
    await expect(ociSaved).toBeVisible();
    await expect(compartment).toBeVisible();
    await expect(neonSaved).toBeVisible();
    await expect(
      page.getByLabel("OCI compartment", { exact: true }),
    ).toHaveCount(0);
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
    await enterOciCredential(page);
    await page.getByRole("button", { name: "Connect OCI" }).click();
    const { target, pages } = ociFixture;
    const compartment = page.getByLabel("OCI compartment", { exact: true });
    await compartment.selectOption({ label: target.compartment.name });
    const save = page.getByRole("button", { name: "Save OCI compartment" });

    app.oci.revoked = true;
    await save.click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(compartment).toHaveValue(target.compartment.id);

    await page.context().setExtraHTTPHeaders({});
    await save.click();
    await expect(
      page.getByText("Owner sign-in required. Reload Setup to sign in again."),
    ).toBeVisible();
    for (const text of [pages.accountId, pages.origin, target.namespace]) {
      await expect(page.getByText(text, { exact: true })).toHaveCount(0);
    }
    for (const label of [
      "OCI tenancy OCID",
      "OCI user OCID",
      "OCI home region",
      "OCI API key fingerprint",
      "OCI RSA private key",
      "OCI compartment",
    ]) {
      await expect(page.getByLabel(label, { exact: true })).toHaveCount(0);
    }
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
    await page.getByRole("button", { name: "Connect OCI" }).click();
    const { otherCompartment, target } = ociFixture;
    const compartment = page.getByLabel("OCI compartment", { exact: true });
    await compartment.selectOption({ label: otherCompartment.name });
    const save = page.getByRole("button", { name: "Save OCI compartment" });
    await expect(save).toBeEnabled();

    const name = page.getByLabel("Exact OCI compartment name", { exact: true });
    await expect(name).toHaveAccessibleDescription(/exact compartment name/);
    await page
      .getByRole("link", { name: "Help finding an OCI compartment" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Choose an OCI compartment" }),
    ).toBeFocused();
    await expect(compartment).toHaveValue(otherCompartment.id);
    const search = page.getByRole("button", { name: "Find OCI compartment" });
    await name.fill("No-Such-Compartment");
    await search.click();
    await expect(
      page.getByText("No accessible active compartments match that name."),
    ).toBeVisible();
    await name.fill(target.compartment.name);
    await search.click();
    await compartment.selectOption({ label: target.compartment.name });
    await save.click();
    await expect(
      page.getByText("OCI compartment saved and access verified."),
    ).toBeVisible();
    await expect(
      page.getByText(target.compartment.name, { exact: true }),
    ).toBeVisible();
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
  const { target, replacement } = ociFixture;
  const oci = page
    .getByRole("heading", { name: "OCI connection" })
    .locator("..");
  const selectionHelp = oci.getByRole("link", {
    name: "Help with OCI compartment access",
  });
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await enterOciCredential(page, replacement);
    await oci.getByRole("button", { name: "Connect OCI" }).click();
    await page
      .getByLabel("OCI compartment", { exact: true })
      .selectOption({ label: target.compartment.name });
    const save = oci.getByRole("button", { name: "Save OCI compartment" });
    app.oci.compartmentAvailable = false;
    await save.click();
    await expect(oci.getByRole("alert")).toContainText(
      "cannot verify access to the requested compartment",
    );
    await expect(selectionHelp).toHaveAttribute(
      "href",
      "/setup#help-select-oci",
    );
    app.oci.compartmentAvailable = true;
    await save.click();
    await oci.getByRole("button", { name: "Change OCI target" }).click();

    app.oci.revoked = true;
    const find = oci.getByRole("button", { name: "Find OCI targets" });
    await enterOciCredential(page);
    await find.click();
    await expect(oci.getByRole("alert")).toContainText(
      "OCI could not authenticate this request",
    );
    await oci
      .getByRole("link", { name: "Help with these OCI key details" })
      .click();
    await expect(
      page.getByRole("heading", { name: "Connect OCI", exact: true }),
    ).toBeFocused();

    app.oci.largeCompartmentList = true;
    await enterOciCredential(page, replacement);
    await find.click();
    await page
      .getByLabel("Exact OCI compartment name", { exact: true })
      .fill("invalid name");
    await oci.getByRole("button", { name: "Find OCI compartment" }).click();
    await expect(oci.getByRole("alert")).toContainText(
      "Enter the exact OCI compartment name",
    );
    await selectionHelp.click();
    await expect(
      page.getByRole("heading", { name: "Choose an OCI compartment" }),
    ).toBeFocused();
    await expect(oci.locator("dl").first().locator("dd").last()).toHaveText(
      target.compartment.name,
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
  let revision: string | null = null;
  const authority = "a".repeat(64);
  const app = await serveSetup(true, async (target, options) => {
    const url = new URL(String(target));
    if (options?.method === "GET") {
      return Response.json({
        authority,
        revision: url.searchParams.get("provider") === "oci" ? revision : null,
      });
    }
    expect(options?.method).toBe("PUT");
    const candidate = JSON.parse(String(options?.body)) as {
      provider: string;
      previous: string | null;
      revision: string;
    };
    expect(candidate).toEqual({
      provider: "oci",
      authority,
      previous: revision,
      revision: expect.any(String),
    });
    revision = candidate.revision;
    return Response.json({ kind: "activated" });
  });
  const oci = page
    .getByRole("heading", { name: "OCI connection" })
    .locator("..");
  const currentCompartment = oci.locator("dl").first().locator("dd").last();
  const { target, otherCompartment, replacement } = ociFixture;
  const saved = oci.getByText("OCI compartment saved and access verified.");
  try {
    await page
      .context()
      .setExtraHTTPHeaders({ "cf-access-jwt-assertion": setupAssertion() });
    await page.goto(`${app.origin}/setup`);
    await enterOciCredential(page);
    await page.getByRole("button", { name: "Connect OCI" }).click();
    await page
      .getByLabel("OCI compartment", { exact: true })
      .selectOption({ label: target.compartment.name });
    await page.getByRole("button", { name: "Save OCI compartment" }).click();
    await expect(saved).toBeVisible();

    await page.getByRole("button", { name: "Rotate OCI key" }).click();
    await enterOciCredential(page, replacement);
    await page.getByRole("button", { name: "Reconnect OCI" }).click();
    await expect(
      page.getByRole("button", { name: "Rotate OCI key" }),
    ).toBeVisible();
    app.oci.revoked = true;
    await page.reload();
    await expect(saved).toBeVisible();
    await expect(currentCompartment).toHaveText(target.compartment.name);

    const stale = await page.context().newPage();
    await stale.goto(`${app.origin}/setup`);
    await expect(
      stale.getByText(target.compartment.name, { exact: true }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Change OCI target" }).click();
    await enterOciCredential(page, replacement);
    await page.getByRole("button", { name: "Find OCI targets" }).click();
    await page
      .getByLabel("OCI compartment", { exact: true })
      .selectOption({ label: otherCompartment.name });
    await expect(currentCompartment).toHaveText(target.compartment.name);
    await page
      .getByRole("button", { name: "Activate OCI compartment" })
      .click();
    await expect(currentCompartment).toHaveText(otherCompartment.name);
    await page.reload();
    await expect(currentCompartment).toHaveText(otherCompartment.name);

    const staleOci = stale
      .getByRole("heading", { name: "OCI connection" })
      .locator("..");
    const staleMessage =
      "OCI Setup changed. Reload the OCI connection and try again.";
    const previousReads = app.oci.requests.length;
    await stale.getByRole("button", { name: "Rotate OCI key" }).click();
    await enterOciCredential(stale, replacement);
    await stale.getByRole("button", { name: "Reconnect OCI" }).click();
    await expect(staleOci.getByRole("alert")).toHaveText(staleMessage);
    await stale
      .getByRole("button", { name: "Keep current OCI target" })
      .click();
    await stale.getByRole("button", { name: "Change OCI target" }).click();
    await enterOciCredential(stale, replacement);
    await stale.getByRole("button", { name: "Find OCI targets" }).click();
    await expect(staleOci.getByRole("alert")).toHaveText(staleMessage);
    expect(app.oci.requests).toHaveLength(previousReads);
    await stale.close();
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
  let checks = 0;
  const checking = Promise.withResolvers<void>();
  const finishCheck = Promise.withResolvers<void>();
  const { target } = ociFixture;
  const app = await serveSetup(true, async (input, options) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/setup-target") {
      return Response.json({ authority, revision: null });
    }
    expect(options?.method).toBe("POST");
    expect(new Headers(options?.headers).get("authorization")).toBe(
      `Bearer ${"t".repeat(40)}`,
    );
    expect(JSON.parse(String(options?.body))).toEqual({
      authority,
      neonRevision: null,
      ociRevision: null,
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
    await enterOciCredential(page);
    await page.getByRole("button", { name: "Connect OCI" }).click();
    await page
      .getByLabel("OCI compartment", { exact: true })
      .selectOption({ label: target.compartment.name });
    await page.getByRole("button", { name: "Save OCI compartment" }).click();
    await expect(
      page.getByText("OCI compartment saved and access verified."),
    ).toBeVisible();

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
    await page.getByRole("button", { name: "Reconnect OCI" }).click();
    await expect(review).toHaveCount(0);
    await expect(history).toBeVisible();
  } finally {
    finishCheck.resolve();
    app.stop();
  }
});
