import { randomUUID } from "node:crypto";
import { type Browser, chromium, expect, test } from "@playwright/test";
import {
  managedFixtureAction,
  managedFixtureOrigin,
  managedFixtureRead,
  managedFixtureScope,
  managedFixtureTrigger,
  managedHostingFixture,
} from "../../../tests/fixtures/managed-bucket-host.ts";
import {
  bucketNameRefreshPath,
  decodeNameRefreshRequest,
  decodeNameRefreshStart,
  type NameRefreshRequest,
  type NameRefreshStart,
} from "../../contracts/bucket-name-refresh.js";
import { usagePeriod } from "../../contracts/oci-storage.js";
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
  overrides?: Parameters<
    Awaited<ReturnType<typeof managedHostingFixture>>["restart"]
  >[0],
) {
  const neon = fixture.restart(overrides);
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

/** Emulate one native scheduling delivery at the real loopback handler. */
async function deliverSchedule(
  schedule: string,
  expected: string,
  id: string = randomUUID(),
) {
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
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ phase: expected });
}

test("the owner reopens the browser to review a name after signed OCI refresh delivery", async ({
  baseURL,
}) => {
  if (!baseURL) {
    throw Error("The managed browser preview is required");
  }
  const fixture = await managedHostingFixture();
  let host: Awaited<ReturnType<typeof hostBucketFixture>> | undefined;
  let ownerBrowser: Browser | undefined;
  try {
    const running = await hostBucketFixture(baseURL, () =>
      composeHostedFixture(fixture),
    );
    host = running;
    ownerBrowser = await chromium.launch();
    const firstContext = await ownerBrowser.newContext({
      baseURL: running.origin,
    });
    const first = await firstContext.newPage();
    await first.goto("/");
    await expect(
      first.getByRole("button", { name: "Refresh name evidence", exact: true }),
    ).toHaveCount(0);
    await first.getByLabel("Owner access token").fill(browserToken);
    await first.getByRole("button", { name: "Connect" }).click();
    const refresh = first.getByRole("region", { name: "Bucket name evidence" });
    await expect(refresh).toContainText("No refresh recorded");
    await expect(
      refresh.getByRole("button", { name: "Run diagnostic name refresh" }),
    ).toHaveCount(0);
    const start = first.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === bucketNameRefreshPath &&
        response.request().method() === "POST",
    );
    await refresh
      .getByRole("button", { name: "Refresh name evidence", exact: true })
      .click();
    const firstStart = await start;
    expect(firstStart.status()).toBe(200);
    const accepted = decodeNameRefreshStart(await firstStart.json());
    expect(accepted.kind).toBe("accepted");
    const request = firstStart.request().postDataJSON();
    await expect(refresh).toContainText("Queued");
    await expect(
      refresh.getByRole("button", { name: "Check refresh status" }),
    ).toBeVisible();
    expect(fixture.wire.refreshCalls).toEqual([]);
    await ownerBrowser.close();
    expect(ownerBrowser.isConnected()).toBe(false);
    ownerBrowser = undefined;

    running.restart();
    for (const phase of [
      "name-refresh-pending",
      "name-refresh-pending",
      "name-refresh-complete",
    ]) {
      await deliverSchedule(`${running.origin}/scheduled`, phase);
    }
    expect(fixture.wire.failures).toEqual([]);
    expect(fixture.wire.refreshCalls).toEqual([
      "discovery",
      managedFixtureScope.tenancy,
      managedFixtureScope.compartment,
    ]);

    ownerBrowser = await chromium.launch();
    const returnedContext = await ownerBrowser.newContext({
      baseURL: running.origin,
    });
    const returned = await returnedContext.newPage();
    await returned.goto("/");
    await expect(returned.getByLabel("Owner access token")).toHaveValue("");
    await returned.getByLabel("Owner access token").fill(browserToken);
    await returned.getByRole("button", { name: "Connect" }).click();
    const saved = returned.getByRole("region", {
      name: "Bucket name evidence",
    });
    await expect(saved.getByText("Complete", { exact: true })).toBeVisible();
    await expect(saved).toContainText("2 of 2 compartments covered");
    const observed = await saved.locator("time").getAttribute("datetime");
    expect(observed).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    await expect(saved).not.toContainText("Fixture.RootCollision");
    const replay = await returned.request.post(bucketNameRefreshPath, {
      headers: {
        authorization: `Bearer ${browserToken}`,
        origin: running.origin,
      },
      data: request,
    });
    expect(await replay.json()).toEqual(accepted);

    const plan = returned.getByRole("region", {
      name: "Review a private OCI bucket",
    });
    await plan
      .getByRole("textbox", { name: "Bucket name" })
      .fill("Fixture.Refreshed");
    await plan.getByRole("button", { name: "Review plan" }).click();
    const collision = plan.getByText("No collision observed", { exact: true });
    await expect(collision).toBeVisible();
    await expect(
      plan
        .locator("dd")
        .filter({ hasText: "No collision observed" })
        .locator("time"),
    ).toHaveAttribute("datetime", observed ?? "");
    const approve = plan.getByRole("button", { name: "Approve bucket plan" });
    await expect(approve).toBeEnabled();
    await saved
      .getByRole("button", { name: "Refresh name evidence", exact: true })
      .click();
    await expect(saved.getByText("Queued", { exact: true })).toBeVisible();
    await expect(approve).toBeDisabled();
    await expect(plan).toContainText(
      "Approval is paused while the name refresh is pending.",
    );
    await expect(collision).toBeVisible();
    await expect(
      plan.getByRole("button", { name: "Review plan" }),
    ).toBeEnabled();
    for (const phase of [
      "name-refresh-pending",
      "name-refresh-pending",
      "name-refresh-complete",
    ]) {
      await deliverSchedule(`${running.origin}/scheduled`, phase);
    }
    await saved.getByRole("button", { name: "Check refresh status" }).click();
    await expect(saved.getByText("Complete", { exact: true })).toBeVisible();
    await expect(approve).toBeEnabled();
    await expect(collision).toBeVisible();
    expect(fixture.wire.failures).toEqual([]);
    await expectNoAxeViolations(returned);
    await returned
      .getByRole("button", { name: "Disconnect", exact: true })
      .click();
    await expect(saved).toHaveCount(0);
    await expect(collision).toHaveCount(0);
  } finally {
    try {
      await ownerBrowser?.close();
    } finally {
      await host?.close();
      await fixture.close();
    }
  }
});

test("diagnostic refresh retries the original intent and reports incomplete coverage", async ({
  browser,
  baseURL,
}) => {
  if (!baseURL) {
    throw Error("The managed browser preview is required");
  }
  const fixture = await managedHostingFixture();
  let host: Awaited<ReturnType<typeof hostBucketFixture>> | undefined;
  try {
    const observed = Date.now();
    const running = await hostBucketFixture(baseURL, () =>
      composeHostedFixture(fixture, {
        BERTH_MANAGED_REQUEST_ACTIVITY: JSON.stringify({
          source: "retained-tenant-ledgers",
          coverage: "complete",
          tenancy: managedFixtureScope.tenancy,
          observedAt: new Date(observed).toISOString(),
          periodStart: usagePeriod(observed).periodStart,
          dispatches: [],
          activeReserves: [],
        }),
      }),
    );
    host = running;
    const schedule = `${running.origin}/scheduled`;
    const headers = {
      authorization: `Bearer ${browserToken}`,
      origin: running.origin,
    };
    const context = await browser.newContext({ baseURL: running.origin });
    const page = await context.newPage();
    const earlier = await page.request.post(bucketNameRefreshPath, {
      headers,
      data: { requestId: randomUUID(), mode: "standard" },
    });
    expect(decodeNameRefreshStart(await earlier.json()).kind).toBe("accepted");
    await deliverSchedule(schedule, "name-refresh-pending");
    await deliverSchedule(schedule, "name-refresh-pending");
    await deliverSchedule(schedule, "name-refresh-complete");
    await fixture.admin.query(
      "UPDATE berth_oci_allowances.storage SET monthly = NULL",
    );

    await page.goto("/");
    await page.getByLabel("Owner access token").fill(browserToken);
    await page.getByRole("button", { name: "Connect" }).click();
    const refresh = page.getByRole("region", { name: "Bucket name evidence" });
    const diagnostic = refresh.getByRole("button", {
      name: "Run diagnostic name refresh",
      exact: true,
    });
    await expect(diagnostic).toBeVisible();
    const lastComplete = await refresh.locator("time").getAttribute("datetime");
    await refresh
      .getByRole("button", { name: "Refresh name evidence", exact: true })
      .click();
    await expect(refresh).toContainText(
      "Refresh rejected. Monthly OCI request headroom is unknown.",
    );
    await expect(refresh.getByText("Complete", { exact: true })).toBeVisible();

    const attempts: unknown[] = [];
    const intents: string[] = [];
    await page.route(
      (url) => url.pathname === bucketNameRefreshPath,
      async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        const intent = decodeNameRefreshRequest(route.request().postDataJSON());
        expect(intent.mode).toBe("diagnostic");
        intents.push(intent.requestId);
        const reply = await route.fetch();
        expect(reply.status()).toBe(200);
        const result = decodeNameRefreshStart(await reply.json());
        expect(result.kind).toBe("accepted");
        attempts.push(result);
        if (attempts.length === 1) {
          await route.abort("connectionreset");
        } else {
          await route.fulfill({ response: reply });
        }
      },
    );
    await diagnostic.click();
    await expect(refresh).toContainText(
      "Refresh start could not be confirmed.",
    );
    await expect(refresh.getByText("Queued", { exact: true })).toBeVisible();
    const joined = await page.request.post(bucketNameRefreshPath, {
      headers,
      data: { requestId: randomUUID(), mode: "standard" },
    });
    expect(await joined.json()).toEqual(attempts[0]);
    await refresh
      .getByRole("button", { name: "Retry diagnostic name refresh" })
      .click();
    await expect(refresh).not.toContainText(
      "Refresh start could not be confirmed.",
    );
    expect(intents).toHaveLength(2);
    expect(intents[1]).toBe(intents[0]);
    expect(attempts[1]).toEqual(attempts[0]);
    await page.unrouteAll();

    const check = refresh.getByRole("button", { name: "Check refresh status" });
    await deliverSchedule(schedule, "name-refresh-pending");
    await check.click();
    await expect(refresh.getByText("Running", { exact: true })).toBeVisible();
    await expect(refresh).toContainText("0 of 2 compartments covered.");
    fixture.wire.refresh.listingHeader = { "opc-next-page": "fixture-page" };
    await deliverSchedule(schedule, "name-refresh-incomplete");
    await check.click();
    await expect(
      refresh.getByText("Incomplete", { exact: true }),
    ).toBeVisible();
    await expect(refresh).toContainText("OCI returned a paginated response.");
    await expect(refresh.locator("time")).toHaveAttribute(
      "datetime",
      lastComplete ?? "",
    );
    await expect(diagnostic).toHaveCount(0);
    expect(fixture.wire.failures).toEqual([]);

    const plan = page.getByRole("region", {
      name: "Review a private OCI bucket",
    });
    await plan
      .getByRole("textbox", { name: "Bucket name" })
      .fill("Fixture.Incomplete");
    await plan.getByRole("button", { name: "Review plan" }).click();
    await expect(plan).toContainText(
      "Availability and ownership of this name could not be verified.",
    );
    await expect(
      plan.getByText("No collision observed", { exact: true }),
    ).toHaveCount(0);
    await expect(
      plan.getByRole("button", { name: "Approve bucket plan" }),
    ).toHaveCount(0);

    await page.route(
      (url) => url.pathname === bucketNameRefreshPath,
      (route) => route.fulfill({ status: 401 }),
    );
    await refresh
      .getByRole("button", { name: "Refresh name evidence", exact: true })
      .click();
    await expect(page.getByLabel("Owner access token")).toBeVisible();
    await expect(refresh).toHaveCount(0);
    await expect(plan).toHaveCount(0);
  } finally {
    await closeLocalHosting(browser, host, fixture);
  }
});

test("retrying a lost refresh receipt keeps the latest queued attempt visible", async ({
  browser,
  baseURL,
}) => {
  if (!baseURL) {
    throw Error("The managed browser preview is required");
  }
  const fixture = await managedHostingFixture();
  let host: Awaited<ReturnType<typeof hostBucketFixture>> | undefined;
  try {
    const running = await hostBucketFixture(baseURL, () =>
      composeHostedFixture(fixture),
    );
    host = running;
    const schedule = `${running.origin}/scheduled`;
    const context = await browser.newContext({ baseURL: running.origin });
    const first = await context.newPage();
    const second = await context.newPage();
    for (const page of [first, second]) {
      await page.goto("/");
      await page.getByLabel("Owner access token").fill(browserToken);
      await page.getByRole("button", { name: "Connect" }).click();
      await expect(
        page.getByRole("region", { name: "Bucket name evidence" }),
      ).toContainText("No refresh recorded");
    }

    const receipts: { intent: NameRefreshRequest; result: NameRefreshStart }[] =
      [];
    await first.route(
      (url) => url.pathname === bucketNameRefreshPath,
      async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        const reply = await route.fetch();
        expect(reply.status()).toBe(200);
        receipts.push({
          intent: decodeNameRefreshRequest(route.request().postDataJSON()),
          result: decodeNameRefreshStart(await reply.json()),
        });
        if (receipts.length === 1) {
          await route.abort("connectionreset");
        } else {
          await route.fulfill({ response: reply });
        }
      },
    );

    const refresh = first.getByRole("region", { name: "Bucket name evidence" });
    await refresh
      .getByRole("button", { name: "Refresh name evidence", exact: true })
      .click();
    await expect(refresh).toContainText(
      "Refresh start could not be confirmed.",
    );
    await expect(refresh.getByText("Queued", { exact: true })).toBeVisible();
    expect(receipts[0]?.result.kind).toBe("accepted");

    await deliverSchedule(schedule, "name-refresh-pending");
    await deliverSchedule(schedule, "name-refresh-pending");
    await deliverSchedule(schedule, "name-refresh-complete");
    const started = second.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === bucketNameRefreshPath &&
        response.request().method() === "POST",
    );
    const otherRefresh = second.getByRole("region", {
      name: "Bucket name evidence",
    });
    await otherRefresh
      .getByRole("button", { name: "Refresh name evidence", exact: true })
      .click();
    const latest = decodeNameRefreshStart(await (await started).json());
    expect(latest.kind).toBe("accepted");
    expect(latest).not.toEqual(receipts[0]?.result);
    await expect(
      otherRefresh.getByText("Queued", { exact: true }),
    ).toBeVisible();

    await refresh
      .getByRole("button", { name: "Retry refresh request" })
      .click();
    await expect(refresh).not.toContainText(
      "Refresh start could not be confirmed.",
    );
    expect(receipts).toHaveLength(2);
    expect(receipts[1]).toEqual(receipts[0]);
    const check = refresh.getByRole("button", { name: "Check refresh status" });
    await expect(check).toBeEnabled();
    await expect(refresh.getByText("Queued", { exact: true })).toBeVisible();
    await deliverSchedule(schedule, "name-refresh-pending");
    await check.click();
    await expect(refresh.getByText("Running", { exact: true })).toBeVisible();
    expect(fixture.wire.failures).toEqual([]);
  } finally {
    await closeLocalHosting(browser, host, fixture);
  }
});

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
    /** Check signed request validation after every delivery in this fixture. */
    const deliver = async (phase: string, id?: string) => {
      await deliverSchedule(schedule, phase, id);
      expect(fixture.wire.failures).toEqual([]);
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
