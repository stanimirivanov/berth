import { type Browser, chromium, expect, type Locator } from "@playwright/test";
import {
  d1FixtureActionToken,
  d1FixtureReadToken,
  d1HostingFixture,
  fixtureReadTokens,
} from "../../../tests/fixtures/d1-host.ts";
import { d1FixturePath } from "../../contracts/d1-fixture";
import { onRequest as historyPages } from "../../functions/api/history/index.ts";
import { onRequest as inventoryPages } from "../../functions/api/inventory/index.ts";
import { onRequest as storagePages } from "../../functions/api/inventory/oci-storage.ts";
import {
  d1FixtureNeon,
  d1FixtureSite,
  onRequest as d1Pages,
} from "../fixture-pages/d1-fixture.ts";
import { hostBucketFixture } from "./bucket-hosting";

const browserToken = "d1-fixture-browser-only".repeat(2);
const d1Bindings = {
  BERTH_D1_FIXTURE_BROWSER: browserToken,
  BERTH_D1_FIXTURE_READ: d1FixtureReadToken,
  BERTH_D1_FIXTURE_ACTION: d1FixtureActionToken,
};
const shellBindings = {
  BERTH_HISTORY_SITE_ORIGIN: d1FixtureSite,
  BERTH_HISTORY_NEON_ORIGIN: d1FixtureNeon,
  BERTH_INVENTORY_NEON_ORIGIN: d1FixtureNeon,
  BERTH_OCI_STORAGE_NEON_ORIGIN: d1FixtureNeon,
  BERTH_HISTORY_ACCESS_TOKEN: browserToken,
  BERTH_HISTORY_UPSTREAM_TOKEN: fixtureReadTokens["/api/history"],
  BERTH_INVENTORY_UPSTREAM_TOKEN: fixtureReadTokens["/api/inventory"],
  BERTH_OCI_STORAGE_UPSTREAM_TOKEN:
    fixtureReadTokens["/api/inventory/oci-storage"],
};

/** Move only requests received on the fixture listener to the canonical synthetic Pages origin. */
function atPagesOrigin(request: Request) {
  const local = new URL(request.url);
  const translated = new Request(
    new URL(local.pathname + local.search, d1FixtureSite),
    request,
  );
  if (translated.headers.get("origin") === local.origin) {
    translated.headers.set("origin", d1FixtureSite);
  }
  return translated;
}

/** Exercise real Pages handlers over HTTP to a separate loopback Neon listener. */
export async function hostD1Journey(
  preview: string | undefined,
  deleteFails = false,
) {
  if (!preview) {
    throw Error("The D1 fixture preview is required");
  }
  const fixture = await d1HostingFixture(deleteFails);
  const calls: string[] = [];
  let browser: Browser | undefined;
  let neon: Awaited<ReturnType<typeof hostBucketFixture>> | undefined;
  let pages: Awaited<ReturnType<typeof hostBucketFixture>> | undefined;

  /** Close browser resources and HTTP listeners before dropping the disposable ledger. */
  async function close() {
    try {
      await browser?.close();
    } finally {
      try {
        await Promise.all([pages?.close(), neon?.close()]);
      } finally {
        await fixture.close();
      }
    }
  }

  try {
    const upstream = await hostBucketFixture(preview, fixture.compose);
    neon = upstream;
    /** Verify the synthetic Neon origin and service token before forwarding to loopback. */
    const transport: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      expect(url.origin).toBe(d1FixtureNeon);
      const token =
        url.pathname === d1FixturePath
          ? request.method === "POST"
            ? d1FixtureActionToken
            : d1FixtureReadToken
          : fixtureReadTokens[url.pathname as keyof typeof fixtureReadTokens];
      expect(token).toBeTruthy();
      expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
      calls.push(`${request.method} ${url.pathname + url.search}`);
      return fetch(
        new Request(
          new URL(url.pathname + url.search, upstream.origin),
          request,
        ),
        {
          redirect: "error",
        },
      );
    };
    const app = await hostBucketFixture(preview, () => ({
      schedule: {
        fetch: () => Promise.resolve(new Response(null, { status: 404 })),
      },
      api: {
        fetch(local: Request) {
          const request = atPagesOrigin(local);
          const path = new URL(request.url).pathname;
          if (path === d1FixturePath) {
            return d1Pages({ request, env: d1Bindings }, transport);
          }
          const context = { request, env: shellBindings };
          if (path === "/api/history") {
            return historyPages(context, transport);
          }
          if (path === "/api/inventory") {
            return inventoryPages(context, transport);
          }
          if (path === "/api/inventory/oci-storage") {
            return storagePages(context, transport);
          }
          return Promise.resolve(new Response(null, { status: 404 }));
        },
      },
    }));
    pages = app;
    return {
      ...fixture,
      pages: app.origin,
      neon: upstream.origin,
      token: browserToken,
      pagesForwarded: calls,
      timestamp: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
      close,
      /** Launch a fresh Chromium instance against the same Pages, Neon and ledger fixture. */
      async launchBrowser() {
        expect(browser?.isConnected() ?? false).toBe(false);
        browser = await chromium.launch();
        return browser;
      },
      /** Recompose the simulated host and deliver directly after Chromium disconnects. */
      async deliver(id: string) {
        expect(browser?.isConnected()).toBe(false);
        upstream.restart();
        const response = await fetch(`${upstream.origin}/scheduled`, {
          method: "POST",
          headers: { "x-d1-fixture-trigger": fixture.scheduleKey },
          body: JSON.stringify(id),
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        });
        expect(response.status).toBe(204);
      },
      /** Capture the real router href before closing Chromium. */
      async savedLink(scope: Locator, label: string) {
        const link = scope.getByRole("link", { name: label, exact: true });
        await expect(link).toHaveAttribute(
          "href",
          /^\/operations\?d1=[a-f0-9-]{36}$/,
        );
        const href = new URL(
          (await link.getAttribute("href")) ?? "",
          app.origin,
        );
        const id = href.searchParams.get("d1") ?? "";
        return { href: href.href, id };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
