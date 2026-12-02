import { expect, type Page, test } from "@playwright/test";
import {
  bucketReviewFixtureReader,
  fixtureOwner,
} from "../../../scripts/bucket-review-fixtures.ts";
import type { BucketProvider } from "../../../src/application/bucket-provisioning/contract.ts";
import {
  bucketProviderFixture,
  bucketProvisioningFixture,
  bucketScheduleRequest,
  fixtureRetryOwner,
} from "../../../tests/fixtures/bucket-provisioning.ts";
import { expectNoAxeViolations } from "../axe";
import { hostBucketFixture } from "./bucket-hosting";

/** Exercise the same-origin application HTTP routes from a real tab. */
async function bindOwnerRoutes(
  page: Page,
  api: { fetch(request: Request): Promise<Response> },
  loseCancellationReply = false,
) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    expect(new URL(request.url()).origin).toBe(new URL(page.url()).origin);
    const body = request.postData();
    const response = await api.fetch(
      new Request(request.url(), {
        method: request.method(),
        headers: await request.allHeaders(),
        ...(body === null ? {} : { body }),
      }),
    );
    if (
      loseCancellationReply &&
      new URL(request.url()).pathname === "/api/history/cancel-provisioning"
    ) {
      expect(response.status).toBe(200);
      await route.abort("connectionreset");
      return;
    }
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    });
  });
}

/** Supply qualifying evidence through approval, then simulate recorded exhaustion. */
async function fixtureWithHeadroomLoss(provider: BucketProvider) {
  let lost = false;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        const requests = evidence.allowances.monthly?.requests.reading;
        if (lost && requests) {
          requests.used = 50_000;
        }
        return evidence;
      },
    },
    provider,
  );
  return {
    ...fixture,
    setHeadroomLost(value: boolean) {
      lost = value;
    },
  };
}

/** Approve through the actual owner controls and keep the saved operation link. */
async function approveFromInfrastructure(page: Page, name: string) {
  await page.goto("/");
  await page.getByLabel("Owner access token").fill(fixtureOwner);
  await page.getByRole("button", { name: "Connect" }).click();
  const panel = page.getByRole("region", {
    name: "Review a private OCI bucket",
  });
  await panel.getByRole("textbox", { name: "Bucket name" }).fill(name);
  await panel.getByRole("button", { name: "Review plan" }).click();
  await panel.getByRole("button", { name: "Approve bucket plan" }).click();
  await expect(panel.getByText("Bucket provisioning approved.")).toBeVisible();
  return panel.getByRole("link", {
    name: "Open provisioning in Operation history",
  });
}

test("the owner approves in Infrastructure and returns to verified presence and linked History after the browser closes", async ({
  browser,
  baseURL,
}) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  try {
    const initial = fixture.restart();
    const context = await browser.newContext({
      ...(baseURL === undefined ? {} : { baseURL }),
    });
    const page = await context.newPage();
    await bindOwnerRoutes(page, initial.api);
    await page.goto("/");
    await page.getByLabel("Owner access token").fill(fixtureOwner);
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(page.getByText("Owner access connected")).toBeVisible();

    const name = "Fixture.BrowserProvisioned";
    const panel = page.getByRole("region", {
      name: "Review a private OCI bucket",
    });
    await panel.getByRole("textbox", { name: "Bucket name" }).fill(name);
    await panel.getByRole("button", { name: "Review plan" }).click();
    const plan = panel.getByRole("region", { name: "Bucket plan review" });
    await expect(plan).toContainText(name);
    await expect(plan).toContainText("Private");
    await expect(plan).toContainText("Standard");
    await expect(plan).toContainText("Execution deadline");
    await expect(plan).toContainText("160 requests");
    await expect(plan).toContainText("40 requests");
    await expectNoAxeViolations(page);

    await plan.getByRole("button", { name: "Approve bucket plan" }).click();
    await expect(plan.getByText("Bucket provisioning approved.")).toBeVisible();
    expect(fake.calls).toEqual([]);
    await plan
      .getByRole("link", { name: "Open provisioning in Operation history" })
      .click();
    const history = page.getByRole("region", { name: "Selected operation" });
    await expect(history.getByText("active", { exact: true })).toBeVisible();
    const historyPath = new URL(page.url()).pathname;
    await context.close();

    const hosted = fixture.restart();
    expect(
      await (await hosted.schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({ phase: "created" });
    const restarted = fixture.restart();
    expect(
      await (await restarted.schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({ phase: "verified" });

    const reopened = await browser.newContext({
      ...(baseURL === undefined ? {} : { baseURL }),
    });
    const returned = await reopened.newPage();
    await bindOwnerRoutes(returned, restarted.api);
    await returned.goto("/");
    await returned.getByLabel("Owner access token").fill(fixtureOwner);
    await returned.getByRole("button", { name: "Connect" }).click();

    const managed = returned.getByRole("list", {
      name: "Managed instances",
    });
    const row = managed
      .getByRole("link", { name: /Review operation/ })
      .filter({ hasText: name });
    await expect(row).toContainText(name);
    await expect(row).toContainText("Verified present");
    await expect(row).toContainText("bucketReviewFixture");
    await expect(row).toContainText("eu-frankfurt-1");
    await expect(
      managed.getByRole("link", { name: `Open ${name} in OCI Console` }),
    ).toHaveAttribute(
      "href",
      `https://cloud.oracle.com/object-storage/buckets/bucketReviewFixture/${name}/objects?region=eu-frankfurt-1`,
    );
    await expect(row).toHaveAttribute("href", historyPath);
    await row.click();
    const completed = returned.getByRole("region", {
      name: "Selected operation",
    });
    await expect(
      completed.getByText("succeeded", { exact: true }),
    ).toBeVisible();
    await expect(completed.getByText("2 / 160")).toBeVisible();
    await expect(completed.getByText("0 / 40")).toBeVisible();
    await expect(
      completed.getByRole("button", { name: /retry provisioning/i }),
    ).toHaveCount(0);
    await expectNoAxeViolations(returned);
    await reopened.close();
    expect(fake.calls.map(({ action }) => action)).toEqual(["create", "get"]);
  } finally {
    await fixture.close();
  }
});

test("the owner reviews and approves one scheduled window and can see it in History", async ({
  page,
}) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  try {
    const { api, schedule } = fixture.restart();
    await bindOwnerRoutes(page, api);
    await page.goto("/");
    await page.getByLabel("Owner access token").fill(fixtureOwner);
    await page.getByRole("button", { name: "Connect" }).click();
    const panel = page.getByRole("region", {
      name: "Review a private OCI bucket",
    });
    const bucket = panel.getByRole("textbox", { name: "Bucket name" });
    const name = `Fixture.${"a".repeat(248)}`;
    await bucket.fill(name);
    const start = panel.getByLabel("Scheduled start (UTC)");
    const review = panel.getByRole("button", { name: "Review plan" });
    const approve = panel.getByRole("button", { name: "Approve bucket plan" });
    const plan = panel.getByRole("region", { name: "Bucket plan review" });
    await expect(start).toHaveCount(0);
    await review.click();
    await expect(approve).toBeEnabled();
    await expect(start).toBeVisible();
    await expect(
      plan.getByText("After approval", { exact: true }),
    ).toBeVisible();
    await expect(
      plan.getByText("Approval deadline", { exact: true }).locator("+ dd time"),
    ).toHaveAttribute("datetime", /Z$/);
    await expect(
      plan
        .getByText("Execution deadline", { exact: true })
        .locator("+ dd time"),
    ).toHaveAttribute("datetime", /Z$/);
    await bucket.fill("Fixture.OtherName");
    await expect(start).toHaveCount(0);
    await bucket.fill(name);
    await review.click();
    await expect(start).toBeVisible();
    const outside = new Date(Date.now() + 30 * 60_000)
      .toISOString()
      .slice(0, 16);
    await start.fill(outside);
    await expect(approve).toHaveCount(0);
    await review.click();
    await expect(
      panel.getByText(
        "The requested start falls outside this review’s valid window.",
      ),
    ).toBeVisible();
    await expect(approve).toHaveCount(0);

    const proposed = new Date(Date.now() + 3 * 60_000)
      .toISOString()
      .slice(0, 16);
    const scheduled = `${proposed}:00.000Z`;
    await start.fill(proposed);
    await review.click();
    await expect(
      plan.getByText("Execution start", { exact: true }).locator("+ dd time"),
    ).toHaveAttribute("datetime", scheduled);
    await expect(
      plan.getByText("Approval deadline", { exact: true }).locator("+ dd time"),
    ).toHaveAttribute("datetime", scheduled);
    await expect(plan.getByText("Compartment", { exact: true })).toBeVisible();
    await expectNoAxeViolations(page);
    await plan.getByRole("button", { name: "Approve bucket plan" }).click();
    await expect(
      plan.getByText("Bucket provisioning scheduled."),
    ).toBeVisible();
    await plan
      .getByRole("link", { name: "Open provisioning in Operation history" })
      .click();
    const history = page.getByRole("region", { name: "Selected operation" });
    await expect(
      history
        .getByText("Scheduled start", { exact: true })
        .locator("+ dd time"),
    ).toHaveAttribute("datetime", scheduled);
    expect(fake.calls).toEqual([]);
    fixture.advanceClock(Date.parse(scheduled) - fixture.now() + 100);
    expect(
      await (await schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({ phase: "created" });
    expect(fake.calls.map(({ action }) => action)).toEqual(["create"]);
  } finally {
    await fixture.close();
  }
});

test("the owner sees waiting headroom in History and cancels before create", async ({
  page,
}) => {
  const fake = bucketProviderFixture();
  const fixture = await fixtureWithHeadroomLoss(fake.provider);
  try {
    const { api, schedule } = fixture.restart();
    await bindOwnerRoutes(page, api, true);
    const history = await approveFromInfrastructure(
      page,
      "Fixture.BrowserWaiting",
    );
    fixture.setHeadroomLost(true);
    expect(
      await (await schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({ phase: "idle" });

    await history.click();
    const selected = page.getByRole("region", { name: "Selected operation" });
    await expect(selected).toContainText("Waiting for verified OCI headroom");
    await expect(selected.getByText("0 / 160")).toBeVisible();
    await expect(selected.getByText("0 / 40")).toBeVisible();
    await expectNoAxeViolations(page);
    await selected.getByRole("button", { name: "Cancel provisioning" }).click();
    await expect(selected).toContainText(
      "Provisioning cancelled before create",
    );
    await expect(
      selected.getByRole("button", { name: "Cancel provisioning" }),
    ).toHaveCount(0);
    fixture.setHeadroomLost(false);
    expect(
      await (await schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({ phase: "idle" });
    expect(fake.calls).toEqual([]);
    await expect(
      selected.getByText("Cancellation could not be confirmed."),
    ).toHaveCount(0);
    await expectNoAxeViolations(page);
  } finally {
    await fixture.close();
  }
});

test("the History cancellation control expires before another schedule delivery", async ({
  page,
}) => {
  const fake = bucketProviderFixture();
  const fixture = await fixtureWithHeadroomLoss(fake.provider);
  try {
    const { api, schedule } = fixture.restart();
    await bindOwnerRoutes(page, api);
    await page.clock.install();
    const history = await approveFromInfrastructure(
      page,
      "Fixture.BrowserExpiry",
    );
    fixture.setHeadroomLost(true);
    expect(
      await (await schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({
      phase: "idle",
    });
    await history.click();
    const selected = page.getByRole("region", { name: "Selected operation" });
    const cancel = selected.getByRole("button", {
      name: "Cancel provisioning",
    });
    await expect(cancel).toBeEnabled();
    await expect(selected).toContainText("Waiting for verified OCI headroom");
    await page.clock.fastForward(15 * 60 * 1000 + 1000);
    await expect(cancel).toHaveCount(0);
    await expect(selected).toContainText("Provisioning approval expired");
    await expect(
      selected.getByRole("link", {
        name: "Review the bucket in Infrastructure",
      }),
    ).toBeVisible();
    await expect(selected.getByText("active", { exact: true })).toBeVisible();
    const operation = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    await selected.getByRole("link", { name: "Back to inbox" }).click();
    const row = page.getByRole("link").filter({ hasText: operation });
    await expect(row).toContainText("Provisioning approval expired");
    expect(fake.calls).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("a confirmed cancellation stays visible while its History refresh fails", async ({
  page,
}) => {
  const fake = bucketProviderFixture();
  const fixture = await fixtureWithHeadroomLoss(fake.provider);
  const refreshStarted = Promise.withResolvers<void>();
  const allowFailure = Promise.withResolvers<void>();
  try {
    const { api, schedule } = fixture.restart();
    await bindOwnerRoutes(page, api);
    await page.clock.install();
    const history = await approveFromInfrastructure(
      page,
      "Fixture.StaleCancellation",
    );
    fixture.setHeadroomLost(true);
    expect(
      await (await schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({
      phase: "idle",
    });
    await history.click();
    const selected = page.getByRole("region", { name: "Selected operation" });
    await expect(selected).toContainText("Waiting for verified OCI headroom");
    const fetched = selected.getByText("Last fetched").locator("time");
    const previouslyFetched = await fetched.getAttribute("datetime");
    expect(previouslyFetched).toBeTruthy();
    await page.clock.fastForward(1_000);
    const detailPath = new URL(page.url()).pathname;
    await page.route(
      `**/api/history/${detailPath.split("/").at(-1)}`,
      async (route) => {
        refreshStarted.resolve();
        await allowFailure.promise;
        await route.fulfill({ status: 503 });
      },
      { times: 1 },
    );

    const cancel = selected.getByRole("button", {
      name: "Cancel provisioning",
    });
    await cancel.click();
    await refreshStarted.promise;
    await expect(selected).toContainText(
      "Provisioning cancelled before create",
    );
    await expect(page.locator("#history-detail-updates")).toHaveText(
      "Provisioning cancelled before create.",
    );
    await expect(cancel).toHaveCount(0);
    await expect(selected).not.toContainText("resume this plan");
    await expect(selected).not.toContainText("Cancelled at");
    await expect(fetched).toHaveAttribute("datetime", previouslyFetched ?? "");
    allowFailure.resolve();
    await expect(selected).toContainText("Operation details are unavailable");
    await expect(selected).toContainText(
      "Provisioning cancelled before create",
    );
    await expect(selected.getByText("active", { exact: true })).toBeVisible();
    await expect(fetched).toHaveAttribute("datetime", previouslyFetched ?? "");

    await selected.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(selected.getByText("failed", { exact: true })).toBeVisible();
    await expect(selected).toContainText("Cancelled at");
    await expect(fetched).not.toHaveAttribute(
      "datetime",
      previouslyFetched ?? "",
    );
    expect(fake.calls).toEqual([]);
  } finally {
    allowFailure.resolve();
    await fixture.close();
  }
});

test("History Retry shows exact post-expiry work and restores its linked result after reload", async ({
  page,
}) => {
  const fake = bucketProviderFixture();
  let first = true;
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async create(target, configuration, signal, dispatch) {
      if (first) {
        first = false;
        throw Error("Synthetic uncertain create");
      }
      return fake.provider.create(target, configuration, signal, dispatch);
    },
    async inspect(_target, dispatch) {
      return { kind: "create-cannot-complete", dispatch };
    },
  });
  try {
    const { api, schedule } = fixture.restart();
    await bindOwnerRoutes(page, api);
    const history = await approveFromInfrastructure(
      page,
      "Fixture.BrowserRetry",
    );
    await schedule.fetch(bucketScheduleRequest());
    fixture.advanceClock(16 * 60_000);
    await history.click();
    const selected = page.getByRole("region", { name: "Selected operation" });
    await expect(selected).toContainText("needs-reconciliation");
    const originalCutoff = await selected
      .getByText("Expires", { exact: true })
      .locator("xpath=following-sibling::dd[1]")
      .locator("time")
      .getAttribute("datetime");

    await selected.getByRole("button", { name: "Retry provisioning" }).click();
    const retry = selected.getByRole("region", { name: "Retry provisioning" });
    await retry.getByLabel("Retry owner credential").fill(fixtureRetryOwner);
    await retry.getByRole("button", { name: "Sign in to Retry" }).click();
    await retry.getByRole("button", { name: "Check provider" }).click();
    await expect(retry).toContainText("Waiting for approval");
    await expect(retry).toContainText("Fixture.BrowserRetry");
    await expect(retry).toContainText("Create the private Standard bucket");
    await expect(retry).toContainText("Verify the exact bucket");
    await expect(retry).toContainText("Protected cleanup reserve");
    await expect(retry).toContainText("3,000,000,000 bytes");
    await expect(retry).toContainText("2,448 requests");
    await expectNoAxeViolations(page);
    await retry.getByRole("button", { name: "Approve proposal" }).click();
    await expect(retry).toContainText("Continuing provisioning");
    expect(fake.calls).toEqual([]);

    const hosted = fixture.restart();
    expect(
      await (await hosted.schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({ phase: "created" });
    expect(
      await (await hosted.schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({ phase: "verified" });
    await page.reload();
    await page.getByLabel("History access token").fill(fixtureOwner);
    await page.getByRole("button", { name: "Load history" }).click();
    await selected.getByRole("button", { name: "Retry provisioning" }).click();
    await retry.getByLabel("Retry owner credential").fill(fixtureRetryOwner);
    await retry.getByRole("button", { name: "Sign in to Retry" }).click();
    await expect(retry).toContainText("Completed");
    await expect(retry).toContainText("Provider observed");
    await expect(
      retry.getByRole("button", { name: "Approve proposal" }),
    ).toHaveCount(0);
    await expect(selected).toContainText("needs-reconciliation");
    await expect(
      selected
        .getByText("Expires", { exact: true })
        .locator("xpath=following-sibling::dd[1]")
        .locator("time"),
    ).toHaveAttribute("datetime", originalCutoff ?? "");
    await expectNoAxeViolations(page);
  } finally {
    await fixture.close();
  }
});

test("Verify bucket retains uncertainty and then puts dated proof on the linked History operation", async ({
  page,
}) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async create(target, configuration, signal, dispatch) {
      await fake.provider.create(target, configuration, signal, dispatch);
      throw Error("Synthetic create reply was lost");
    },
  });
  try {
    let inconclusive = true;
    let checks = 0;
    const arrived = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { api, schedule } = fixture.restart({
      async observeVerification(target, signal) {
        checks++;
        if (inconclusive) {
          arrived.resolve();
          await finish.promise;
        }
        return inconclusive
          ? { kind: "inconclusive" }
          : {
              kind: "present",
              authority: "authoritative",
              coverage: "complete",
              observation: await fake.provider.get(target, signal),
              observedAt: new Date(fixture.now()).toISOString(),
            };
      },
    });
    await bindOwnerRoutes(page, api);
    const name = "Fixture.VerifyHistory";
    const operation = await approveFromInfrastructure(page, name);
    const savedLink = await operation.getAttribute("href");
    expect(
      (await (await schedule.fetch(bucketScheduleRequest())).json()).phase,
    ).toBe("needs-reconciliation");
    await page.getByRole("button", { name: "Refresh inventory" }).click();
    const inventory = page.getByRole("list", {
      name: "Managed instances",
    });
    const group = inventory.getByRole("listitem").filter({ hasText: name });
    const row = group.getByRole("link", { name: /Review operation/ });
    await expect(row).toContainText("Creation remains unresolved.");
    const verify = group.getByRole("button", { name: `Verify bucket ${name}` });
    await expect(
      inventory.getByRole("button", { name: /^Verify bucket/ }),
    ).toHaveCount(1);
    await verify.focus();
    await verify.press("Enter");
    await arrived.promise;
    await expect(page.getByText("Checking bucket presence…")).toBeVisible();
    try {
      await expect(verify).toBeFocused({ timeout: 1000 });
      await expect(verify).toHaveAttribute("aria-disabled", "true");
      await verify.press("Enter");
    } finally {
      finish.resolve();
    }
    await expect(verify).toBeFocused();
    expect(checks).toBe(1);
    await expect(row).toContainText(
      "The provider response could not establish presence.",
    );
    await expect(row).toContainText("No verified observation");
    inconclusive = false;
    fixture.advanceClock(6000);
    await verify.click();
    await expect(row).toContainText("Verified present");
    await expect(row.locator("time")).toHaveAttribute("datetime", /T/);
    await expectNoAxeViolations(page);
    await row.click();
    await expect(page).toHaveURL(new RegExp(`${savedLink}$`));
    const detail = page.getByRole("region", { name: "Selected operation" });
    await expect(detail.getByText("Bucket presence verified")).toBeVisible();
    await expect(
      detail.getByText("needs-reconciliation", { exact: true }),
    ).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test("the owner reviews exact teardown and returns to dated removal after closing the browser", async ({
  browser,
  baseURL,
}) => {
  let now = Date.now;
  const fake = bucketProviderFixture(() => now());
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  now = fixture.now;
  let host: Awaited<ReturnType<typeof hostBucketFixture>> | undefined;
  try {
    if (!baseURL) {
      throw Error("The built preview is required");
    }
    const running = await hostBucketFixture(baseURL, fixture.restart);
    host = running;
    const scheduleUrl = `${running.origin}/scheduled`;
    const sendSchedule = (request: Request) =>
      fetch(new Request(scheduleUrl, request), {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    const delivery = (id?: string) => sendSchedule(bucketScheduleRequest(id));

    const context = await browser.newContext({ baseURL: running.origin });
    const approvalPage = await context.newPage();
    const name = "Fixture.BrowserTeardown";
    const provisioningLink = await approveFromInfrastructure(
      approvalPage,
      name,
    );
    await provisioningLink.click();
    await expect(
      approvalPage.getByRole("region", { name: "Selected operation" }),
    ).toContainText("active");
    const provisioningPath = new URL(approvalPage.url()).pathname;
    const executionDeadline = await approvalPage
      .locator("dt", { hasText: /^Expires$/ })
      .locator("+ dd time")
      .getAttribute("datetime");
    expect(executionDeadline).toBeTruthy();
    const deadline = Date.parse(executionDeadline ?? "");
    expect(deadline).toBeGreaterThan(fixture.now());
    await context.close();
    expect(browser.contexts()).toHaveLength(0);
    expect(fake.calls).toEqual([]);

    const untrusted = await sendSchedule(
      new Request(scheduleUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${fixtureOwner}` },
      }),
    );
    expect(untrusted.status).toBe(401);
    const rejectedDeliveries = [
      [
        "invocation mismatch",
        bucketScheduleRequest(undefined, {
          header: "fixture-other-invocation",
        }),
      ],
      [
        "wrong trigger",
        bucketScheduleRequest(undefined, {
          triggerId: "fixture-wrong-trigger",
        }),
      ],
      [
        "stale timestamp",
        bucketScheduleRequest(undefined, {
          scheduledAt: new Date(Date.now() - 600_000).toISOString(),
        }),
      ],
    ] as const;
    for (const [reason, request] of rejectedDeliveries) {
      expect((await sendSchedule(request)).status, reason).toBe(400);
    }
    expect(fake.calls).toEqual([]);
    const createDelivery = "fixture-offline-create";
    running.restart();
    expect(await (await delivery(createDelivery)).json()).toEqual({
      phase: "created",
    });
    running.restart();
    expect(await (await delivery(createDelivery)).json()).toEqual({
      phase: "idle",
    });
    fixture.advanceClock(1_000);
    const verificationStartedAt = fixture.now();
    expect(await (await delivery()).json()).toEqual({ phase: "verified" });
    const verificationFinishedAt = fixture.now();
    fixture.advanceClock(deadline - fixture.now() + 1_000);
    running.restart();
    expect(await (await delivery()).json()).toEqual({ phase: "idle" });
    expect(fake.observations.has(name)).toBe(true);

    const teardownContext = await browser.newContext({
      baseURL: running.origin,
    });
    const page = await teardownContext.newPage();
    await page.clock.setFixedTime(fixture.now());
    await page.goto(provisioningPath);
    await page.getByLabel("History access token").fill(fixtureOwner);
    await page.getByRole("button", { name: "Load history" }).click();
    const provisioning = page.getByRole("region", {
      name: "Selected operation",
    });
    await expect(
      provisioning.getByText("succeeded", { exact: true }),
    ).toBeVisible();
    await expect(
      provisioning.locator("dt", { hasText: /^Expires$/ }).locator("+ dd time"),
    ).toHaveAttribute("datetime", new Date(deadline).toISOString());
    await expect(provisioning.getByText("2 / 160")).toBeVisible();
    await expect(provisioning.getByText("0 / 40")).toBeVisible();
    await page
      .getByRole("link", { name: "Infrastructure", exact: true })
      .click();
    const managed = page
      .getByRole("list", { name: "Managed instances" })
      .getByRole("link", { name: /Review operation/ })
      .filter({ hasText: name });
    await expect(managed).toContainText("Verified present");
    await expect(managed).toHaveAttribute("href", provisioningPath);
    const observedAt = Date.parse(
      (await managed
        .locator("dt", { hasText: /^Observed$/ })
        .locator("+ dd time")
        .getAttribute("datetime")) ?? "",
    );
    expect(observedAt).toBeGreaterThanOrEqual(verificationStartedAt);
    expect(observedAt).toBeLessThanOrEqual(verificationFinishedAt);
    expect(observedAt).toBeLessThan(deadline);
    await page
      .getByRole("button", { name: `Review teardown for ${name}` })
      .click();
    const review = page.getByRole("region", { name: "Bucket teardown review" });
    await expect(review).toContainText(name);
    await expect(review).toContainText("bucketReviewFixture");
    await expect(review).toContainText("Execution deadline");
    await expect(review).toContainText("7 requests");
    await expect(review).toContainText("40 of 40 requests remaining");
    await expectNoAxeViolations(page);
    await review
      .getByRole("button", { name: "Approve bucket teardown" })
      .click();
    const link = review.getByRole("link", {
      name: "Open teardown in Operation history",
    });
    await expect(link).toBeVisible();
    expect(fake.calls.map(({ action }) => action)).toEqual(["create", "get"]);
    await link.click();
    const history = page.getByRole("region", { name: "Selected operation" });
    await expect(history.getByText("Teardown queued")).toBeVisible();
    const historyPath = new URL(page.url()).pathname;
    expect(historyPath).not.toBe(provisioningPath);
    await teardownContext.close();
    expect(browser.contexts()).toHaveLength(0);

    running.restart();
    fixture.advanceClock(1_000);
    const teardownStartedAt = fixture.now();
    expect(await (await delivery()).json()).toEqual({ phase: "removed" });
    const teardownFinishedAt = fixture.now();
    expect(fake.observations.has(name)).toBe(false);
    expect(fake.calls.map(({ action }) => action)).toEqual([
      "create",
      "get",
      "identity",
      "objects",
      "versions",
      "uploads",
      "revision",
      "delete",
      "absence",
    ]);
    for (const { target } of fake.calls) {
      expect(target).toEqual(fake.calls[0]?.target);
    }
    running.restart();
    const reopened = await browser.newContext({ baseURL: running.origin });
    const returned = await reopened.newPage();
    await returned.clock.setFixedTime(fixture.now());
    await returned.goto(historyPath);
    await returned.getByLabel("History access token").fill(fixtureOwner);
    await returned.getByRole("button", { name: "Load history" }).click();
    const completed = returned.getByRole("region", {
      name: "Selected operation",
    });
    await expect(
      completed.getByText("Bucket removal verified", { exact: true }),
    ).toBeVisible();
    const removedAt = Date.parse(
      (await completed
        .getByText(/^Recorded at /)
        .locator("time")
        .getAttribute("datetime")) ?? "",
    );
    expect(removedAt).toBeGreaterThan(deadline);
    expect(removedAt).toBeGreaterThanOrEqual(teardownStartedAt);
    expect(removedAt).toBeLessThanOrEqual(teardownFinishedAt);
    await expect(completed.getByText("7 / 7")).toBeVisible();
    await expect(
      completed.getByRole("link", { name: "Open provisioning operation" }),
    ).toHaveAttribute("href", provisioningPath);
    await expectNoAxeViolations(returned);
    await returned
      .getByRole("link", { name: "Infrastructure", exact: true })
      .click();
    await expect(
      returned.getByRole("list", { name: "Managed instances" }),
    ).toBeVisible();
    await expect(
      returned.getByRole("heading", { name, exact: true }),
    ).toHaveCount(0);
    await expect(returned.getByText("Partial / no-go")).toBeVisible();
    await reopened.close();
  } finally {
    try {
      await host?.close();
    } finally {
      try {
        await Promise.all(browser.contexts().map((context) => context.close()));
      } finally {
        await fixture.close();
      }
    }
  }
});

test("a blocked teardown explains the retained versions and keeps the owner cleanup path", async ({
  page,
}) => {
  const fake = bucketProviderFixture();
  const fixture = await bucketProvisioningFixture(undefined, {
    ...fake.provider,
    async teardown(step, ...args) {
      const result = await fake.provider.teardown(step, ...args);
      return step === "versions" ? { kind: "nonempty" } : result;
    },
  });
  try {
    const workflow = fixture.restart();
    await bindOwnerRoutes(page, workflow.api);
    const name = "Fixture.BlockedTeardown";
    await approveFromInfrastructure(page, name);
    await workflow.schedule.fetch(bucketScheduleRequest());
    await workflow.schedule.fetch(bucketScheduleRequest());
    await page.getByRole("button", { name: "Refresh inventory" }).click();
    await page
      .getByRole("button", { name: `Review teardown for ${name}` })
      .click();
    await page.getByRole("button", { name: "Approve bucket teardown" }).click();
    const link = page.getByRole("link", {
      name: "Open teardown in Operation history",
    });
    await expect(link).toBeVisible();
    expect(
      await (await workflow.schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({ phase: "versions-present" });
    await link.click();
    const selected = page.getByRole("region", { name: "Selected operation" });
    await expect(
      selected.getByText(/Teardown blocked by retained versions/),
    ).toBeVisible();
    await expect(
      selected.getByRole("link", { name: "Independent owner cleanup" }),
    ).toBeVisible();
    const focusedRead = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return (
        url.pathname === "/api/inventory" && url.searchParams.has("instance")
      );
    });
    await selected
      .getByRole("link", { name: "Review the bucket in Infrastructure" })
      .click();
    const recoveryUrl = new URL(page.url());
    const requestUrl = new URL((await focusedRead).url());
    expect(recoveryUrl.searchParams.get("instance")).toMatch(/^[a-f0-9-]{36}$/);
    expect(requestUrl.searchParams.get("instance")).toBe(
      recoveryUrl.searchParams.get("instance"),
    );
    await expect(
      page.getByRole("heading", { name, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: `Review teardown of ${name}` }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: `Review teardown for ${name}` }),
    ).toBeVisible();
    await expectNoAxeViolations(page);
  } finally {
    await fixture.close();
  }
});
