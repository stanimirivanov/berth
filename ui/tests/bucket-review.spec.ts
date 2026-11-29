import { expect, type Page, test } from "@playwright/test";
import {
  bucketReviewFixtureApi,
  fixtureNames,
  fixtureOwner,
} from "../../scripts/bucket-review-fixtures.ts";
import { expectNoAxeViolations } from "./axe";

const now = Date.parse("2026-11-28T14:15:00.000Z");
const retainedInstance = "10000000-0000-4000-8000-000000000021";
const unresolvedOperation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa22";

/** Drive the actual review HTTP adapter through same-origin fixture requests. */
async function connect(page: Page) {
  const api = bucketReviewFixtureApi(() => now);
  await page.clock.install({ time: new Date(now) });
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    expect(new URL(request.url()).origin).toBe(new URL(page.url()).origin);
    expect(request.method()).toBe("GET");
    const response = await api.fetch(
      new Request(request.url(), { headers: request.headers() }),
    );
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    });
  });
  await page.goto("/");
  const panel = page.getByRole("region", {
    name: "Review a private OCI bucket",
  });
  await expect(panel).toHaveCount(0);
  await page.getByLabel("Owner access token").fill(fixtureOwner);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByText("Owner access connected")).toBeVisible();
  return panel;
}

/** Submit a name using the only editable field in the review form. */
async function review(page: Page, name: string) {
  await page.getByRole("textbox", { name: "Bucket name" }).fill(name);
  await page.getByRole("button", { name: "Review plan" }).click();
}

test("the owner reviews fixed settings, effective free allowances and separate request bounds", async ({
  page,
}) => {
  const panel = await connect(page);
  await expect(panel.getByRole("textbox")).toHaveCount(1);
  await review(page, fixtureNames.accepted);
  const result = panel.getByRole("region", { name: "Bucket plan review" });
  await expect(result).toContainText(fixtureNames.accepted);
  await expect(result).toContainText("Private");
  await expect(result).toContainText("Standard");
  await expect(result).toContainText("3 GB");
  await expect(result).toContainText("2,490 requests");
  await expect(result).toContainText("160 requests");
  await expect(result).toContainText("40 requests");
  await expect(result).toContainText("80% threshold reached");
  await expect(result).toContainText("95% threshold reached");
  await expect(result).toContainText("Uncertain dispatches");
  await expect(result).toContainText("Advisory for an empty bucket");
  await expect(result.getByRole("status")).toContainText(
    "No approval blockers",
  );
  await expect(
    panel.getByRole("button", { name: /approve|create|enqueue/i }),
  ).toHaveCount(0);
  await expectNoAxeViolations(page);
});

test("review distinguishes blocked plans from expired or unverified evidence", async ({
  page,
}) => {
  const panel = await connect(page);
  await review(page, fixtureNames.exhausted);
  await expect(panel).toContainText("Shared storage allowance is exhausted");
  await expect(panel).toContainText("Insufficient monthly requests");
  await expect(panel).toContainText("100% threshold reached");
  await review(page, fixtureNames.expired);
  await expect(panel).toContainText("Stale");
  await expect(panel).toContainText(
    "Verified shared storage headroom is unavailable",
  );
  await review(page, fixtureNames.account);
  await expect(panel).toContainText(
    "Always Free-only eligibility could not be verified",
  );
  await expect(panel).not.toContainText("Advisory for an empty bucket");
});

test("a collision asks for another name and verified ownership links to Inventory or History", async ({
  page,
}) => {
  const panel = await connect(page);
  await review(page, fixtureNames.collision);
  await expect(panel.getByRole("status")).toContainText("Choose another name");
  await expect(panel.getByRole("link")).toHaveCount(0);
  await review(page, fixtureNames.inventory);
  await panel.getByRole("link", { name: "Open Infrastructure entry" }).click();
  await expect(page).toHaveURL(new RegExp(`#instance-${retainedInstance}$`));
  await expect(page.locator(`#instance-${retainedInstance}`)).toContainText(
    fixtureNames.inventory,
  );
  await review(page, fixtureNames.history);
  await panel
    .getByRole("link", { name: "Open provisioning in Operation history" })
    .click();
  await expect(page).toHaveURL(`/operations/${unresolvedOperation}`);
  await expect(
    page.getByRole("region", { name: "Selected operation" }),
  ).toContainText(unresolvedOperation);
});

test("a denied review clears the current plan and protected Infrastructure state", async ({
  page,
}) => {
  const panel = await connect(page);
  await review(page, fixtureNames.accepted);
  await expect(
    panel.getByRole("region", { name: "Bucket plan review" }),
  ).toBeVisible();
  const instances = page.getByRole("list", { name: "Managed instances" });
  await expect(instances).toBeVisible();
  await page.route("**/api/inventory/bucket-review?*", (route) =>
    route.fulfill({ status: 403 }),
  );
  await review(page, "Denied.Fixture");
  await expect(panel).toHaveCount(0);
  await expect(instances).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText(
    "Access to Infrastructure is blocked",
  );
});

test("the visible review expires and the owner can review again", async ({
  page,
}) => {
  const panel = await connect(page);
  await review(page, fixtureNames.accepted);
  await expect(panel.getByRole("status")).toContainText("No approval blockers");
  await page.clock.fastForward(600_000);
  await expect(panel.getByRole("status")).toContainText(
    "Review evidence expired",
  );
  await expect(panel).not.toContainText("2,490 requests");
  await expect(panel).toContainText("3 GB");
  await expect(panel).toContainText("Advisory for an empty bucket");
  await review(page, fixtureNames.accepted);
  await expect(panel.getByRole("status")).toContainText("No approval blockers");
});

test("a blocked review ages current meters and its account indicator while preserving Unknown", async ({
  page,
}) => {
  const panel = await connect(page);
  await review(page, fixtureNames.expired);
  await expect(panel.getByRole("status")).toContainText("Approval blockers");
  await expect(panel).toContainText("2,490 requests");
  await expect(panel).toContainText("Advisory for an empty bucket");

  await page.clock.fastForward(600_000);
  const definitions = panel.getByRole("definition");
  await expect(definitions.filter({ hasText: "Stale" })).toHaveCount(2);
  await expect(definitions.filter({ hasText: "Unknown" })).toHaveCount(1);
  await expect(panel).not.toContainText("2,490 requests");
  await expect(panel).not.toContainText("95% threshold reached");
  await expect(panel).toContainText("Advisory for an empty bucket");

  await page.clock.fastForward(300_000);
  await expect(panel).not.toContainText("Advisory for an empty bucket");
  await expect(panel.getByRole("status")).toContainText("Approval blockers");
});

test("outbound evidence can expire while required headroom remains eligible", async ({
  page,
}) => {
  const panel = await connect(page);
  await review(page, fixtureNames.outbound);
  await expect(panel.getByRole("status")).toContainText("No approval blockers");
  await expect(panel).toContainText("400 GB");
  await expect(panel).toContainText(
    "Outbound transfer · Near limit (95% threshold reached)",
  );

  await page.clock.fastForward(60_000);
  await expect(
    panel.getByRole("definition").filter({ hasText: "Stale" }),
  ).toHaveCount(1);
  await expect(panel).not.toContainText("400 GB");
  await expect(panel).not.toContainText(
    "Outbound transfer · Near limit (95% threshold reached)",
  );
  await expect(panel).toContainText("2,490 requests");
  await expect(panel).toContainText("Advisory for an empty bucket");
  await expect(panel.getByRole("status")).toContainText("No approval blockers");
});

test("a reviewed match stays outside the loaded keyset until inventory covers its exact identity", async ({
  page,
}) => {
  const panel = await connect(page);
  const lower = "10000000-0000-4000-8000-000000000020";
  const higher = "10000000-0000-4000-8000-000000000023";
  const row = {
    instance: lower,
    operation: unresolvedOperation,
    displayName: "Fixture.Other",
    region: "eu-frankfurt-1",
    namespace: "bucketReviewFixture",
    presence: "verified-present",
    observedAt: new Date(now).toISOString(),
    lastVerifiedAt: new Date(now).toISOString(),
    uncertainty: null,
  };
  const responses = [
    { items: [], next: null },
    { items: [row], next: lower },
    {
      items: [
        { ...row, instance: higher, displayName: fixtureNames.inventory },
      ],
      next: null,
    },
  ];
  await page.route(/\/api\/inventory\?/, (route) => {
    const response = responses.shift();
    expect(response).toBeDefined();
    return route.fulfill({
      json: {
        ...response,
        coverage: "complete",
        offering: "oci-object-storage-bucket",
      },
    });
  });
  const refresh = page.getByRole("button", { name: "Refresh inventory" });
  await refresh.click();
  await expect(page.getByText("No known instances")).toBeVisible();

  await review(page, fixtureNames.inventory);
  const matched = panel.getByRole("link", {
    name: "Open Infrastructure entry",
  });
  await expect(matched).toHaveAttribute(
    "href",
    `#instance-${retainedInstance}`,
  );
  const old = page.locator(`#instance-${retainedInstance}`);
  await expect(old).toBeVisible();

  await refresh.click();
  await expect(page.getByRole("button", { name: "Show more" })).toBeVisible();
  await expect(old).toBeVisible();
  await expect(matched).toBeVisible();

  await refresh.click();
  await expect(page.locator(`#instance-${higher}`)).toBeVisible();
  await expect(old).toHaveCount(0);
  await expect(matched).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: fixtureNames.inventory }),
  ).toHaveCount(1);
});
