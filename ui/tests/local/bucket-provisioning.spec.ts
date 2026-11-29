import { expect, type Page, test } from "@playwright/test";
import {
  bucketReviewFixtureReader,
  fixtureOwner,
} from "../../../scripts/bucket-review-fixtures.ts";
import {
  bucketProviderFixture,
  bucketProvisioningFixture,
  bucketScheduleRequest,
} from "../../../tests/fixtures/bucket-provisioning.ts";
import { expectNoAxeViolations } from "../axe";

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

    const managed = returned.getByRole("navigation", {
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

test("the owner sees waiting headroom in History and cancels before create", async ({
  page,
}) => {
  const fake = bucketProviderFixture();
  let headroomLost = false;
  const fixture = await bucketProvisioningFixture(
    {
      async read(name, now) {
        const evidence = await bucketReviewFixtureReader.read(name, now);
        const requests = evidence.allowances.monthly?.requests.reading;
        if (headroomLost && requests) {
          requests.used = 50_000;
        }
        return evidence;
      },
    },
    fake.provider,
  );
  try {
    const { api, schedule } = fixture.restart();
    await bindOwnerRoutes(page, api, true);
    await page.goto("/");
    await page.getByLabel("Owner access token").fill(fixtureOwner);
    await page.getByRole("button", { name: "Connect" }).click();
    const panel = page.getByRole("region", {
      name: "Review a private OCI bucket",
    });
    await panel
      .getByRole("textbox", { name: "Bucket name" })
      .fill("Fixture.BrowserWaiting");
    await panel.getByRole("button", { name: "Review plan" }).click();
    await panel.getByRole("button", { name: "Approve bucket plan" }).click();
    await expect(
      panel.getByText("Bucket provisioning approved."),
    ).toBeVisible();
    headroomLost = true;
    expect(
      await (await schedule.fetch(bucketScheduleRequest())).json(),
    ).toEqual({ phase: "idle" });

    await panel
      .getByRole("link", { name: "Open provisioning in Operation history" })
      .click();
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
    headroomLost = false;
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
  const fixture = await bucketProvisioningFixture(undefined, fake.provider);
  try {
    const { api } = fixture.restart();
    await bindOwnerRoutes(page, api);
    await page.clock.install();
    await page.goto("/");
    await page.getByLabel("Owner access token").fill(fixtureOwner);
    await page.getByRole("button", { name: "Connect" }).click();
    const panel = page.getByRole("region", {
      name: "Review a private OCI bucket",
    });
    await panel
      .getByRole("textbox", { name: "Bucket name" })
      .fill("Fixture.BrowserExpiry");
    await panel.getByRole("button", { name: "Review plan" }).click();
    await panel.getByRole("button", { name: "Approve bucket plan" }).click();
    await panel
      .getByRole("link", { name: "Open provisioning in Operation history" })
      .click();

    const selected = page.getByRole("region", { name: "Selected operation" });
    const cancel = selected.getByRole("button", {
      name: "Cancel provisioning",
    });
    await expect(cancel).toBeEnabled();
    await page.clock.fastForward(15 * 60 * 1000 + 1000);
    await expect(cancel).toHaveCount(0);
    await expect(selected).toContainText("Provisioning approval expired");
    await expect(
      selected.getByRole("link", {
        name: "Review the bucket in Infrastructure",
      }),
    ).toBeVisible();
    expect(fake.calls).toEqual([]);
  } finally {
    await fixture.close();
  }
});
