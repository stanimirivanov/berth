import { expect, type Page, test } from "@playwright/test";
import { fixtureOwner } from "../../../scripts/bucket-review-fixtures.ts";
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
