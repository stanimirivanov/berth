import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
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

const artifact = new URL("../../dist/owner-setup/", import.meta.url);
const browser = new URL("ui/browser/", artifact);
const draftMigration = new URL("sql/setup-draft.sql", artifact);
const neonMigration = new URL("sql/setup-neon.sql", artifact);

/** Mount the staged routes against a synthetic Access application and local SQLite. */
async function serveSetup(seeded: boolean) {
  const [
    { onRequest: setupPage },
    { onRequest: setupApi },
    { onRequest: neonApi },
  ]: [
    typeof import("../../functions/setup"),
    typeof import("../../functions/api/setup"),
    typeof import("../../functions/api/setup/neon"),
  ] = await Promise.all([
    import(new URL("ui/functions/setup.ts", artifact).href),
    import(new URL("ui/functions/api/setup.ts", artifact).href),
    import(new URL("ui/functions/api/setup/neon.ts", artifact).href),
  ]);
  const { db, binding } = setupDatabase(
    ":memory:",
    (await readFile(draftMigration, "utf8")) +
      (await readFile(neonMigration, "utf8")),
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
  };
  const neon = setupNeonProvider();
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
      const request = new Request(url, {
        method: incoming.method ?? "GET",
        headers,
        ...(chunks.length ? { body: Buffer.concat(chunks).toString() } : {}),
      });
      if (
        url.pathname === "/setup" ||
        url.pathname === "/api/setup" ||
        url.pathname === "/api/setup/neon"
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
              : await neonApi({ request, env }, neon.fetch);
        outgoing.writeHead(
          response.status,
          Object.fromEntries(response.headers),
        );
        outgoing.end(await response.text());
        return;
      }
      const asset = /^\/([\w.-]+\.(js|css|ico))$/.exec(url.pathname);
      if (asset?.[1] && asset[2]) {
        outgoing.setHeader(
          "content-type",
          {
            js: "text/javascript",
            css: "text/css",
            ico: "image/x-icon",
          }[asset[2]] ?? "application/octet-stream",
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
    include: ["/setup", "/api/setup", "/api/setup/neon"],
    exclude: [],
  });
  for (const file of [
    "ui/functions/setup.ts",
    "ui/functions/api/setup.ts",
    "sql/setup-draft.sql",
    "sql/setup-neon.sql",
    "ui/functions/api/setup/neon.ts",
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
    await page
      .getByLabel("Neon project", { exact: true })
      .selectOption({ label: neonFixture.project.name });
    await page
      .getByLabel("Neon branch", { exact: true })
      .selectOption({ label: neonFixture.branch.name });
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
