import { expect, type Page, test } from "@playwright/test";
import {
  invalidRetryApprovals,
  invalidRetryProposals,
  preciseRetryApproval,
  preciseRetryProposal,
} from "../../tests/fixtures/retry-wire";
import { item } from "./history-fixture";

const { operation, proposal } = preciseRetryProposal;
const root = `/api/retry/operations/${operation}`;

/** Open the compiled app with only synthetic History, Retry session and operation responses. */
async function openRetry(
  page: Page,
  readStatus: () => object,
  approval = preciseRetryApproval,
) {
  await page.clock.setFixedTime(new Date("2028-02-29T21:57:00Z"));
  const record = item(operation);
  await page.route("**/api/history**", (route) =>
    route.fulfill({
      json: new URL(route.request().url()).pathname.endsWith(operation)
        ? record
        : { items: [record], next: null },
    }),
  );
  await page.route("**/api/retry/session", (route) => {
    const expiresAt = "2028-02-29T22:01:00Z";
    return route.fulfill({
      json: {
        session: `brr1.${Date.parse(expiresAt)}.${operation}.${"s".repeat(43)}`,
        expiresAt,
      },
    });
  });
  await page.route(`**${root}/continuation`, (route) =>
    route.fulfill({ json: readStatus() }),
  );
  await page.route(`**${root}/proposals/${proposal}/approve`, (route) => {
    expect(route.request().method()).toBe("POST");
    return route.fulfill({ json: approval });
  });
  await page.goto(`/operations/${operation}`);
  await page.getByLabel("History access token").fill("h".repeat(40));
  await page.getByRole("button", { name: "Load history" }).click();
  await page.getByRole("button", { name: "Retry provisioning" }).click();
  await page
    .getByLabel("Retry owner credential")
    .fill(`berth-retry-owner-v1.${"o".repeat(43)}`);
  await page.getByRole("button", { name: "Sign in to Retry" }).click();
  return page.getByRole("region", { name: "Retry provisioning" });
}

test("Retry accepts precisely ordered proposals and approvals in Chromium", async ({
  page,
}) => {
  let status: object = preciseRetryApproval;
  const panel = await openRetry(page, () => status);
  const recorded = panel.getByText(
    "Approval recorded. The separately authorized executor still needs activation.",
  );
  await expect(recorded).toBeVisible();

  status = preciseRetryProposal;
  await panel.getByRole("button", { name: "Check retry status" }).click();
  const approve = panel.getByRole("button", { name: "Approve proposal" });
  await expect(approve).toBeVisible();
  await expect(
    panel.getByText("Feb 29, 2028, 10:00:00 PM", { exact: true }),
  ).toHaveCount(4);
  await approve.click();
  await expect(recorded).toBeVisible();
});

for (const [reason, body] of Object.entries(invalidRetryProposals)) {
  test(`Retry rejects a proposal with ${reason} in Chromium`, async ({
    page,
  }) => {
    const panel = await openRetry(page, () => body);
    await expect(panel.getByRole("alert")).toContainText(
      "Retry status is unavailable.",
    );
    await expect(
      panel.getByRole("button", { name: "Approve proposal" }),
    ).toHaveCount(0);
  });
}

for (const [reason, body] of Object.entries(invalidRetryApprovals)) {
  test(`Retry rejects an approval with ${reason} in Chromium`, async ({
    page,
  }) => {
    let status: object = preciseRetryProposal;
    const panel = await openRetry(page, () => status, body);
    await panel.getByRole("button", { name: "Approve proposal" }).click();
    const alert = panel.getByRole("alert");
    await expect(alert).toContainText("The response was interrupted.");
    const continuing = panel.getByText("Continuing provisioning", {
      exact: true,
    });
    await expect(continuing).toHaveCount(0);

    status = body;
    await panel.getByRole("button", { name: "Check retry status" }).click();
    await expect(alert).toContainText("Retry status is unavailable.");
    await expect(continuing).toHaveCount(0);
  });
}
