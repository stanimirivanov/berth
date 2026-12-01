import { readdir, readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import { d1FixtureActionToken } from "../../../tests/fixtures/d1-host.ts";
import { bucketNameRefreshPath } from "../../contracts/bucket-name-refresh";
import {
  type D1FixtureHistory,
  d1FixtureName,
  d1FixturePath,
} from "../../contracts/d1-fixture";
import { hostD1Journey } from "./d1-hosting";

/** Open a saved D1 link and establish owner access in the current browser. */
async function loadHistory(page: Page, path: string, token: string) {
  await page.goto(path);
  await page.getByLabel("History access token").fill(token);
  await page.getByRole("button", { name: "Load history" }).click();
  return page.getByRole("region", { name: "Selected D1 operation" });
}

test("D1 owner approves separate operations and verifies exact removal after both browser closures", async ({
  baseURL,
}) => {
  const fixture = await hostD1Journey(baseURL);
  try {
    const first = await fixture.launchBrowser();
    const owner = await first.newPage();
    const navigation = await owner.goto(fixture.pages);
    const policy = navigation?.headers()["content-security-policy"];
    expect(policy).toContain("script-src 'self';");
    expect(policy).toContain("style-src 'self' 'sha256-");
    expect(policy).toContain("connect-src 'self';");
    expect(policy).not.toContain("unsafe-inline");
    await owner.getByLabel("Owner access token").fill(fixture.token);
    await owner.getByRole("button", { name: "Connect" }).click();
    const inventory = owner.getByRole("region", {
      name: "D1 fixture Inventory",
    });
    await inventory
      .getByRole("button", { name: "Review D1 provisioning" })
      .click();
    await expect(
      inventory.getByText(d1FixtureName, { exact: true }),
    ).toBeVisible();
    await inventory
      .getByRole("button", { name: "Approve D1 provisioning" })
      .click();
    const provisioning = await fixture.savedLink(
      inventory,
      "Open D1 provisioning in Operation history",
    );
    await first.close();
    expect(fixture.calls).toEqual([]);

    await fixture.deliver(provisioning.id);
    await fixture.deliver(provisioning.id);

    const second = await fixture.launchBrowser();
    const page = await second.newPage();
    const create = await loadHistory(page, provisioning.href, fixture.token);
    await expect(
      create.getByText("D1 presence verified", { exact: true }),
    ).toBeVisible();
    await expect(create.getByText("2 / 2", { exact: true })).toBeVisible();
    await expect(
      create.locator("time[data-evidence='presence']"),
    ).toHaveAttribute("datetime", fixture.timestamp);
    await page
      .getByRole("link", { name: "Infrastructure", exact: true })
      .click();
    const row = page.getByRole("region", { name: "D1 fixture Inventory" });
    await expect(row.getByText(fixture.uuid, { exact: true })).toBeVisible();
    await expect(row.getByText("Verified", { exact: true })).toBeVisible();
    await row.getByRole("button", { name: "Review D1 teardown" }).click();
    await row.getByRole("button", { name: "Approve D1 teardown" }).click();
    const teardown = await fixture.savedLink(
      row,
      "Open D1 teardown in Operation history",
    );
    expect(teardown.id).not.toBe(provisioning.id);
    await second.close();
    expect(fixture.calls).toEqual(["hosted inventory", "hosted create"]);

    await fixture.deliver(teardown.id);
    await fixture.deliver(teardown.id);

    const returned = await fixture.launchBrowser();
    const history = await returned.newPage();
    const deletion = await loadHistory(history, teardown.href, fixture.token);
    await expect(
      deletion.getByText("D1 removal verified", { exact: true }),
    ).toBeVisible();
    await expect(deletion.getByText("3 / 3", { exact: true })).toBeVisible();
    await expect(
      deletion.locator("time[data-evidence='removal']"),
    ).toHaveAttribute("datetime", fixture.timestamp);
    await expect(
      deletion.getByRole("link", { name: "Open D1 provisioning" }),
    ).toHaveAttribute(
      "href",
      new URL(provisioning.href).pathname + new URL(provisioning.href).search,
    );
    await deletion.getByRole("link", { name: "Open D1 provisioning" }).click();
    await expect(
      deletion.getByRole("link", { name: "Open D1 teardown" }),
    ).toBeVisible();
    await history
      .getByRole("link", { name: "Infrastructure", exact: true })
      .click();
    const final = history.getByRole("region", { name: "D1 fixture Inventory" });
    await expect(
      final.getByText("No known D1 instances", { exact: true }),
    ).toBeVisible();
    await expect(final.getByText(fixture.uuid, { exact: true })).toHaveCount(0);
    expect(fixture.calls).toEqual([
      "hosted inventory",
      "hosted create",
      "hosted get",
      "hosted delete",
      "hosted inventory",
    ]);
    expect(fixture.remaining()).toEqual([fixture.replacement]);
  } finally {
    await fixture.close();
  }
});

test("D1 keeps failed hosted teardown Uncertain until exact independently admitted owner evidence", async ({
  baseURL,
}) => {
  const fixture = await hostD1Journey(baseURL, true);
  try {
    const first = await fixture.launchBrowser();
    const provision = await first.newPage();
    await provision.goto(fixture.pages);
    await provision.getByLabel("Owner access token").fill(fixture.token);
    await provision.getByRole("button", { name: "Connect" }).click();
    const setup = provision.getByRole("region", {
      name: "D1 fixture Inventory",
    });
    await setup.getByRole("button", { name: "Review D1 provisioning" }).click();
    await setup
      .getByRole("button", { name: "Approve D1 provisioning" })
      .click();
    const created = await fixture.savedLink(
      setup,
      "Open D1 provisioning in Operation history",
    );
    await first.close();
    await fixture.deliver(created.id);

    const second = await fixture.launchBrowser();
    const remove = await second.newPage();
    await loadHistory(remove, created.href, fixture.token);
    await remove
      .getByRole("link", { name: "Infrastructure", exact: true })
      .click();
    const rows = remove.getByRole("region", { name: "D1 fixture Inventory" });
    await expect(rows.getByText(fixture.uuid, { exact: true })).toBeVisible();
    await rows.getByRole("button", { name: "Review D1 teardown" }).click();
    await rows.getByRole("button", { name: "Approve D1 teardown" }).click();
    const removed = await fixture.savedLink(
      rows,
      "Open D1 teardown in Operation history",
    );
    await second.close();
    await fixture.deliver(removed.id);
    await fixture.deliver(removed.id);
    expect(fixture.remaining()).toEqual([fixture.uuid]);
    expect(fixture.calls).toEqual([
      "hosted inventory",
      "hosted create",
      "hosted get",
      "hosted delete",
    ]);

    const returned = await fixture.launchBrowser();
    const page = await returned.newPage();
    const failed = await loadHistory(page, removed.href, fixture.token);
    await expect(
      failed.getByText("Needs attention", { exact: true }),
    ).toBeVisible();
    await expect(
      failed.getByText("needs-reconciliation", { exact: true }),
    ).toBeVisible();
    await expect(failed.getByText("2 / 3", { exact: true })).toBeVisible();
    await page
      .getByRole("link", { name: "Infrastructure", exact: true })
      .click();
    const inventory = page.getByRole("region", {
      name: "D1 fixture Inventory",
    });
    await expect(
      inventory.getByText("Uncertain", { exact: true }),
    ).toBeVisible();
    await expect(
      inventory.getByText(fixture.uuid, { exact: true }),
    ).toBeVisible();

    const evidence = await fixture.independentCleanup(removed.id);
    expect(evidence.listing.databases.map((reading) => reading.uuid)).toEqual([
      fixture.replacement,
    ]);
    await inventory
      .getByRole("button", { name: "Refresh D1 Inventory" })
      .click();
    await expect(
      inventory.getByText("No known D1 instances", { exact: true }),
    ).toBeVisible();
    await expect(
      inventory.getByText(fixture.uuid, { exact: true }),
    ).toHaveCount(0);
    const receipt = await loadHistory(page, removed.href, fixture.token);
    await expect(
      receipt.getByText("needs-reconciliation", { exact: true }),
    ).toBeVisible();
    await expect(receipt.getByText("2 / 3", { exact: true })).toBeVisible();
    await expect(
      receipt.getByText("Needs attention", { exact: true }),
    ).toHaveCount(0);
    await expect(receipt.locator("time[data-evidence='removal']")).toHaveCount(
      0,
    );
    await expect(
      receipt.locator("time[data-evidence='owner-delete']"),
    ).toHaveAttribute("datetime", evidence.acknowledgment.observedAt);
    await expect(
      receipt.locator("time[data-evidence='owner-absence']"),
    ).toHaveAttribute("datetime", evidence.listing.observedAt);
    expect(fixture.remaining()).toEqual([fixture.replacement]);
    expect(fixture.calls).toEqual([
      "hosted inventory",
      "hosted create",
      "hosted get",
      "hosted delete",
      "owner get",
      "owner delete",
      "owner inventory",
    ]);
  } finally {
    await fixture.close();
  }
});

test("D1 History applies only the latest queued selection and clears it on access denial", async ({
  page,
}) => {
  const first = "11111111-1111-4111-8111-111111111111";
  const second = "22222222-2222-4222-8222-222222222222";
  const third = "33333333-3333-4333-8333-333333333333";
  const requests: string[] = [];
  const stale = Promise.withResolvers<void>();
  const denial = Promise.withResolvers<void>();
  const related = new Map([
    [first, second],
    [second, third],
    [third, first],
  ]);
  await page.route("**/api/history", (route) =>
    route.fulfill({ json: { items: [], next: null } }),
  );
  await page.route(`**${d1FixturePath}?operation=*`, async (route) => {
    const id =
      new URL(route.request().url()).searchParams.get("operation") ?? "";
    requests.push(id);
    if (requests.length > 3 && id === first) {
      await stale.promise;
    }
    if (requests.length > 3 && id === second) {
      await denial.promise;
      await route.fulfill({ status: 401 });
      return;
    }
    await route.fulfill({
      json: {
        kind: "history",
        action: "create",
        id,
        related: related.get(id) ?? null,
        name: d1FixtureName,
        uuid: null,
        outcome: "active",
        needsAttention: false,
        authorizedAt: "2026-09-19T12:00:00.000Z",
        presenceAt: null,
        removalAt: null,
        ownerDeleteAt: null,
        ownerAbsenceAt: null,
        used: 0,
        limit: 2,
      } satisfies D1FixtureHistory,
    });
  });

  try {
    const detail = await loadHistory(
      page,
      `/operations?d1=${first}`,
      "d".repeat(40),
    );
    const link = detail.getByRole("link", { name: "Open D1 teardown" });
    for (const id of [first, second, third]) {
      await expect(detail.getByText(id, { exact: true })).toBeVisible();
      await link.click();
    }
    await expect.poll(() => requests).toEqual([first, second, third, first]);
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(third));
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(second));
    await expect(detail).toHaveAttribute("aria-busy", "true");
    expect(requests).toEqual([first, second, third, first]);

    stale.resolve();
    await expect
      .poll(() => requests)
      .toEqual([first, second, third, first, second]);
    await expect(detail.getByText(first, { exact: true })).toHaveCount(0);
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(third));
    denial.resolve();
    await expect(
      page.getByText("Access denied. Enter a valid history token."),
    ).toBeVisible();
    await expect(detail).toHaveCount(0);
    expect(requests).toEqual([first, second, third, first, second]);
  } finally {
    stale.resolve();
    denial.resolve();
  }
});

test("D1 Pages and simulated Neon deny unauthorized, malformed and misplaced dispatch requests", async ({
  baseURL,
}) => {
  const fixture = await hostD1Journey(baseURL);
  try {
    const path = `${fixture.pages}${d1FixturePath}`;
    const authorized = {
      authorization: `Bearer ${fixture.token}`,
      origin: fixture.pages,
      "content-type": "application/json",
    };
    const response = (url: string, init: RequestInit = {}) =>
      fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
    expect((await response(path)).status).toBe(401);
    expect(
      (
        await response(path, {
          method: "POST",
          headers: { ...authorized, origin: "https://outside.fixture" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await response(`${path}?operation=not-a-uuid`, { headers: authorized }))
        .status,
    ).toBe(400);
    for (const body of [
      "{",
      JSON.stringify({ action: "review-create", id: "extra" }),
      JSON.stringify({ action: "owner-removal" }),
      JSON.stringify({ action: "approve", id: "not-a-uuid" }),
      JSON.stringify({ action: "review-create", pad: "x".repeat(200) }),
    ]) {
      expect(
        (await response(path, { method: "POST", headers: authorized, body }))
          .status,
      ).toBe(400);
    }
    expect(
      (
        await response(`${fixture.pages}/scheduled`, {
          method: "POST",
          headers: authorized,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await response(`${fixture.neon}${d1FixturePath}`, {
          headers: authorized,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await response(`${fixture.pages}/scheduled`, {
          method: "POST",
          headers: { "x-d1-fixture-trigger": fixture.scheduleKey },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await response(`${fixture.neon}${d1FixturePath}`, {
          method: "POST",
          headers: {
            ...authorized,
            authorization: `Bearer ${d1FixtureActionToken}`,
          },
          body: JSON.stringify({ action: "approve", id: "not-a-uuid" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await response(`${fixture.neon}/scheduled`, {
          method: "POST",
          headers: authorized,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await response(`${fixture.neon}/scheduled`, {
          method: "POST",
          headers: { "x-d1-fixture-trigger": fixture.scheduleKey },
          body: JSON.stringify({ id: "extra" }),
        })
      ).status,
    ).toBe(400);
    expect(fixture.pagesForwarded).toEqual([]);
    expect(fixture.calls).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("D1 routes and browser controls are confined to the separately staged fixture", async () => {
  const fixture = new URL("../../dist/d1-fixture/ui/", import.meta.url);
  const routes = await readFile(
    new URL("browser/_routes.json", fixture),
    "utf8",
  );
  expect(JSON.parse(routes).include).toContain(d1FixturePath);
  expect(JSON.parse(routes).include).not.toContain("/scheduled");
  expect(JSON.parse(routes).include).not.toContain(bucketNameRefreshPath);
  expect(await readdir(new URL("functions/api/", fixture))).not.toContain(
    "[[managed]].ts",
  );
  const fixtureAssets = new URL("browser/", fixture);
  for (const file of await readdir(fixtureAssets)) {
    if (file.endsWith(".js")) {
      const chunk = await readFile(new URL(file, fixtureAssets), "utf8");
      expect(chunk).not.toContain(bucketNameRefreshPath);
      expect(chunk).not.toContain("Refresh name evidence");
      expect(chunk).not.toContain("Run diagnostic name refresh");
    }
  }
  expect(await readdir(new URL("functions/api/", fixture))).toContain(
    "d1-fixture.ts",
  );
  for (const release of ["../../dist/read-only/", "../../dist/managed/ui/"]) {
    const root = new URL(release, import.meta.url);
    const releaseRoutes = await readFile(
      new URL("browser/_routes.json", root),
      "utf8",
    );
    expect(releaseRoutes).not.toContain(d1FixturePath);
    expect(
      await readdir(new URL("functions/", root), { recursive: true }),
    ).not.toContain("api/d1-fixture.ts");
    const assets = new URL("browser/", root);
    for (const file of await readdir(assets)) {
      if (file.endsWith(".js")) {
        const chunk = await readFile(new URL(file, assets), "utf8");
        expect(chunk).not.toContain(d1FixturePath);
        expect(chunk).not.toContain("Review D1 provisioning");
      }
    }
  }
});
