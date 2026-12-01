import { randomUUID } from "node:crypto";
import { type Browser, expect, test } from "@playwright/test";
import {
  managedFixtureAction,
  managedFixtureOrigin,
  managedFixtureRead,
  managedFixtureTrigger,
  managedHostingFixture,
} from "../../../tests/fixtures/managed-bucket-host.ts";
import { bucketNameRefreshPath } from "../../contracts/bucket-name-refresh.js";
import { onRequest as pagesHandler } from "../../functions/api/[[managed]].ts";
import { expectNoAxeViolations } from "../axe";
import { hostBucketFixture } from "./bucket-hosting";

const site = "https://berth-managed.fixture";
const browserToken = "managed-browser-fixture-only".repeat(2);
const bindings = {
  BERTH_HISTORY_SITE_ORIGIN: site,
  BERTH_BUCKET_NEON_ORIGIN: managedFixtureOrigin,
  BERTH_BUCKET_ACCESS_TOKEN: browserToken,
  BERTH_BUCKET_READ_UPSTREAM_TOKEN: managedFixtureRead,
  BERTH_BUCKET_ACTION_UPSTREAM_TOKEN: managedFixtureAction,
};

/** Translate only the verified loopback origin into the synthetic Pages HTTPS origin. */
function atPagesOrigin(request: Request) {
  const local = new URL(request.url);
  const canonical = new URL(site);
  canonical.pathname = local.pathname;
  canonical.search = local.search;
  const translated = new Request(canonical, request);
  if (translated.headers.get("origin") === local.origin) {
    translated.headers.set("origin", site);
  }
  return translated;
}

/** Use the actual Pages handler and intercept its one fixed upstream before any network call. */
function composeHostedFixture(
  fixture: Awaited<ReturnType<typeof managedHostingFixture>>,
) {
  const neon = fixture.restart();
  return {
    api: {
      fetch(request: Request) {
        return pagesHandler(
          { request: atPagesOrigin(request), env: bindings },
          async (input, init) => {
            const upstream = new Request(input, init);
            expect(new URL(upstream.url).origin).toBe(managedFixtureOrigin);
            return neon.fetch(upstream);
          },
        );
      },
    },
    schedule: neon,
  };
}

/** The fixture owns the local HTTP server and contexts, including after assertions fail. */
async function closeLocalHosting(
  browser: Browser,
  host: Awaited<ReturnType<typeof hostBucketFixture>> | undefined,
  fixture: Awaited<ReturnType<typeof managedHostingFixture>>,
) {
  try {
    await Promise.all(browser.contexts().map((context) => context.close()));
  } finally {
    try {
      await host?.close();
    } finally {
      await fixture.close();
    }
  }
}

test("managed Pages and Neon complete separately approved OCI work with the owner browser closed", async ({
  browser,
  baseURL,
}) => {
  if (!baseURL) {
    throw Error("The action-enabled browser preview is required");
  }
  const fixture = await managedHostingFixture();
  let host: Awaited<ReturnType<typeof hostBucketFixture>> | undefined;
  try {
    const running = await hostBucketFixture(baseURL, () =>
      composeHostedFixture(fixture),
    );
    host = running;
    const schedule = `${running.origin}/scheduled`;
    const deliver = async (expected: string, id = randomUUID()) => {
      const response = await fetch(schedule, {
        method: "POST",
        headers: { "x-neon-trigger-invocation-id": id },
        body: JSON.stringify({
          version: 1,
          invocation_id: id,
          trigger: { type: "schedule", id: managedFixtureTrigger },
          data: { scheduled_at: new Date().toISOString() },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      expect(fixture.wire.failures).toEqual([]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ phase: expected });
    };
    const deniedTrigger = await fetch(schedule, {
      method: "POST",
      headers: { authorization: `Bearer ${browserToken}` },
      signal: AbortSignal.timeout(5000),
    });
    expect(deniedTrigger.status).toBe(401);

    const setup = await fetch(running.origin + bucketNameRefreshPath, {
      method: "POST",
      headers: {
        authorization: `Bearer ${browserToken}`,
        "content-type": "application/json",
        origin: running.origin,
      },
      body: JSON.stringify({ requestId: randomUUID(), mode: "standard" }),
      signal: AbortSignal.timeout(5000),
    });
    expect(setup.status).toBe(200);
    expect(await setup.json()).toMatchObject({ kind: "accepted" });
    await deliver("name-refresh-pending");
    await deliver("name-refresh-pending");
    await deliver("name-refresh-complete");

    const first = await browser.newContext({ baseURL: running.origin });
    const approval = await first.newPage();
    await approval.goto("/");
    await approval.getByLabel("Owner access token").fill(browserToken);
    await approval.getByRole("button", { name: "Connect" }).click();
    const plan = approval.getByRole("region", {
      name: "Review a private OCI bucket",
    });
    const name = "Fixture.ManagedHosting";
    await plan.getByRole("textbox", { name: "Bucket name" }).fill(name);
    await plan.getByRole("button", { name: "Review plan" }).click();
    await plan.getByRole("button", { name: "Approve bucket plan" }).click();
    const provisioning = plan.getByRole("link", {
      name: "Open provisioning in Operation history",
    });
    await expect(provisioning).toBeVisible();
    const provisioningPath = (await provisioning.getAttribute("href")) ?? "";
    expect(provisioningPath).toMatch(/^\/operations\/[a-f0-9-]{36}$/);
    await first.close();
    expect(browser.contexts()).toHaveLength(0);
    expect(fixture.wire.calls).toEqual([]);

    const create = randomUUID();
    running.restart();
    await deliver("created", create);
    await deliver("idle", create);
    await deliver("verified");
    expect(fixture.wire.calls).toEqual(["create", "get"]);

    const second = await browser.newContext({ baseURL: running.origin });
    const teardown = await second.newPage();
    await teardown.goto(provisioningPath);
    await teardown.getByLabel("History access token").fill(browserToken);
    await teardown.getByRole("button", { name: "Load history" }).click();
    const provisioningDetail = teardown.getByRole("region", {
      name: "Selected operation",
    });
    await expect(
      provisioningDetail.getByText("succeeded", { exact: true }),
    ).toBeVisible();
    await expect(provisioningDetail.getByText("2 / 160")).toBeVisible();
    await expect(provisioningDetail.getByText("0 / 40")).toBeVisible();
    await teardown
      .getByRole("link", { name: "Infrastructure", exact: true })
      .click();
    const instance = teardown
      .getByRole("list", { name: "Managed instances" })
      .getByRole("link", { name: /Review operation/ })
      .filter({ hasText: name });
    await expect(instance).toContainText("Verified present");
    await expect(instance).toHaveAttribute("href", provisioningPath);
    await teardown
      .getByRole("button", { name: `Review teardown for ${name}` })
      .click();
    const teardownReview = teardown.getByRole("region", {
      name: "Bucket teardown review",
    });
    await expect(teardownReview).toContainText("7 requests");
    await expect(teardownReview).toContainText("40 of 40 requests remaining");
    await teardownReview
      .getByRole("button", { name: "Approve bucket teardown" })
      .click();
    const approved = teardownReview.getByRole("link", {
      name: "Open teardown in Operation history",
    });
    await expect(approved).toBeVisible();
    const teardownPath = (await approved.getAttribute("href")) ?? "";
    expect(teardownPath).toMatch(/^\/operations\/[a-f0-9-]{36}$/);
    expect(teardownPath).not.toBe(provisioningPath);
    await second.close();
    expect(browser.contexts()).toHaveLength(0);
    expect(fixture.wire.calls).toEqual(["create", "get"]);

    running.restart();
    const remove = randomUUID();
    await deliver("removed", remove);
    await deliver("idle", remove);
    expect(fixture.wire.calls).toEqual([
      "create",
      "get",
      "get",
      "objects",
      "versions",
      "uploads",
      "get",
      "delete",
      "absence",
    ]);

    const returned = await browser.newContext({ baseURL: running.origin });
    const history = await returned.newPage();
    await history.goto(teardownPath);
    await history.getByLabel("History access token").fill(browserToken);
    await history.getByRole("button", { name: "Load history" }).click();
    const detail = history.getByRole("region", { name: "Selected operation" });
    await expect(
      detail.getByText("Bucket removal verified", { exact: true }),
    ).toBeVisible();
    await expect(detail.getByText("7 / 7")).toBeVisible();
    await expect(
      detail.getByRole("link", { name: "Open provisioning operation" }),
    ).toHaveAttribute("href", provisioningPath);
    await expectNoAxeViolations(history);
    await history
      .getByRole("link", { name: "Infrastructure", exact: true })
      .click();
    await expect(
      history.getByText("No known instances", { exact: true }),
    ).toBeVisible();
    await expect(
      history.getByRole("heading", { name, exact: true }),
    ).toHaveCount(0);
    await expect(history.getByText("Partial / no-go")).toBeVisible();
  } finally {
    await closeLocalHosting(browser, host, fixture);
  }
});
