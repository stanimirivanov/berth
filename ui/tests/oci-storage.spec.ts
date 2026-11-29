import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { expectNoAxeViolations } from "./axe";
import { inventoryPage, verified } from "./inventory-fixture";
import { reportedOutboundSnapshot } from "./oci-allowance-fixture";

const observedAt = "2026-11-28T14:12:00.000Z";
const respondedAt = "2026-11-28T14:01:00.000Z";
const cutoffAt = "2026-11-28T14:00:00.000Z";
const expiresAt = "2026-11-28T16:00:00.000Z";
const token = "h".repeat(40);

function storageReading(usedBytes = 4_000_000_000) {
  return {
    attemptedAt: observedAt,
    gap: null,
    reading: {
      usedBytes,
      limitBytes: 20_000_000_000,
      observedAt,
      respondedAt,
      accountingCutoff: cutoffAt,
      expiresAt,
      source: "OCI",
    },
  };
}

function storagePanel(page: Page) {
  return page.getByRole("region", { name: "OCI Object Storage allowance" });
}

function collectionStatus(page: Page) {
  return page
    .getByRole("region", { name: "OCI allowances", exact: true })
    .getByRole("status")
    .filter({ hasText: /^Collection / });
}

function refreshAllowances(page: Page) {
  return page.getByRole("button", { name: "Refresh OCI allowances" });
}

async function connect(page: Page) {
  await page.getByLabel("Owner access token").fill(token);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
}

async function openInfrastructure(page: Page, time = observedAt) {
  await page.clock.install({ time: new Date(time) });
  await page.route(/\/api\/inventory\?/, (route) =>
    route.fulfill({ json: inventoryPage([verified]) }),
  );
  await page.goto("/");
}

test("Infrastructure shows a saved tenancy-wide OCI storage reading after Owner access", async ({
  page,
}) => {
  let requests = 0;
  await page.route("**/api/inventory/oci-storage", (route) => {
    requests++;
    expect(route.request().method()).toBe("GET");
    expect(new URL(route.request().url()).origin).toBe(
      new URL(page.url()).origin,
    );
    expect(route.request().headers().authorization).toBe(`Bearer ${token}`);
    return route.fulfill({ json: storageReading() });
  });
  await openInfrastructure(page);
  const storage = storagePanel(page);
  await expect(storage).toHaveCount(0);
  expect(requests).toBe(0);

  await connect(page);
  await expect(storage.getByText("Current", { exact: true })).toBeVisible();
  await expect(storage.getByText("4 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("16 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("OCI", { exact: true })).toBeVisible();
  await expect(storage.locator(`time[datetime="${observedAt}"]`)).toBeVisible();
  await expect(
    storage.locator(`time[datetime="${respondedAt}"]`),
  ).toBeVisible();
  await expect(storage).toContainText("including buckets outside Berth");
  await expect(
    page.getByRole("heading", { name: "Alpha bucket" }),
  ).toBeVisible();
  expect(requests).toBe(1);
});

test("Infrastructure accessibility: connected Inventory and OCI storage allowance", async ({
  page,
}) => {
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({ json: storageReading() }),
  );
  await openInfrastructure(page);
  await connect(page);
  await expect(
    page.getByText("Owner access connected", { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "OCI Object Storage bucket" })
      .getByRole("heading", { name: verified.displayName, exact: true }),
  ).toBeVisible();
  const storage = storagePanel(page);
  await expect(storage.getByText("Current", { exact: true })).toBeVisible();
  await expect(storage.getByText("4 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("16 GB", { exact: true })).toBeVisible();
  await expectNoAxeViolations(page);
});

test("refreshing saved OCI storage shows the highest warning band and floors exhausted headroom at zero", async ({
  page,
}) => {
  let usedBytes = 15_999_999_999;
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({ json: storageReading(usedBytes) }),
  );
  await openInfrastructure(page);
  const inventoryReads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/inventory") {
      inventoryReads.push(request.method());
    }
  });

  const storage = storagePanel(page);
  const refresh = refreshAllowances(page);
  await connect(page);
  await expect(
    storage.getByText("15.999999999 GB", { exact: true }),
  ).toBeVisible();
  await expect(storage.getByText("Approaching limit")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Alpha bucket" }),
  ).toBeVisible();

  usedBytes = 16_000_000_000;
  await refresh.click();
  await expect(
    storage.getByText("Approaching limit (80% threshold reached)"),
  ).toBeVisible();

  usedBytes = 19_000_000_000;
  await refresh.click();
  await expect(
    storage.getByText("Near limit (95% threshold reached)"),
  ).toBeVisible();
  await expect(storage.getByText("Approaching limit")).toHaveCount(0);

  usedBytes = 20_000_000_000;
  await refresh.click();
  await expect(
    storage.getByText("Limit reached (100% threshold reached)"),
  ).toBeVisible();
  await expect(storage.getByText("0 GB", { exact: true })).toBeVisible();

  usedBytes = 21_000_000_000;
  await refresh.click();
  await expect(storage.getByText("21 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("0 GB", { exact: true })).toBeVisible();
  expect(inventoryReads).toEqual(["GET"]);
});

test("refreshing saved evidence preserves the last observation when coverage is incomplete and expires a current reading", async ({
  page,
}) => {
  let saved: unknown = storageReading(19_000_000_000);
  let unavailable = false;
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill(unavailable ? { status: 503 } : { json: saved }),
  );
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  const refresh = refreshAllowances(page);

  await expect(storage.getByText("Current", { exact: true })).toBeVisible();
  await expect(storage.getByText("1 GB", { exact: true })).toBeVisible();
  saved = {
    ...storageReading(19_000_000_000),
    gap: "storage-coverage-unverified",
  };
  await refresh.click();
  await expect(storage.getByText("Stale", { exact: true })).toBeVisible();
  await expect(storage).toContainText(
    "OCI did not return a qualifying tenancy-wide storage byte count.",
  );
  await expect(storage.getByText("19 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("1 GB", { exact: true })).toHaveCount(0);
  await expect(storage.getByText("Near limit")).toHaveCount(0);

  saved = storageReading();
  await refresh.click();
  await expect(storage.getByText("Current", { exact: true })).toBeVisible();
  unavailable = true;
  await refresh.click();
  await expect(storage.getByText("Stale", { exact: true })).toBeVisible();
  await expect(storage).toContainText(
    "Saved OCI storage evidence could not be read.",
  );
  await expect(storage.getByText("4 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("16 GB", { exact: true })).toHaveCount(0);

  unavailable = false;
  await refresh.click();
  await expect(storage.getByText("Current", { exact: true })).toBeVisible();
  await page.clock.fastForward(2 * 60 * 60 * 1000 + 1);
  await expect(storage.getByText("Stale", { exact: true })).toBeVisible();
  await expect(storage).toContainText("The saved OCI reading has expired.");
  await expect(storage.getByText("4 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("16 GB", { exact: true })).toHaveCount(0);
});

test("returning to Infrastructure reads saved storage again and explains missing qualifying evidence", async ({
  page,
}) => {
  let saved: unknown = { attemptedAt: null, gap: null, reading: null };
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({ json: saved }),
  );
  await page.route("**/api/history", (route) =>
    route.fulfill({ json: { items: [], next: null } }),
  );
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  await expect(storage.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(storage).toContainText(
    "No qualifying OCI storage reading has been saved.",
  );
  await expect(storage.getByText("Remaining allowance")).toHaveCount(0);
  await expect(storage.getByText("0 GB", { exact: true })).toHaveCount(0);

  await page.getByRole("link", { name: "Open operation history" }).click();
  await expect(
    page.getByRole("heading", { name: "Operation history" }),
  ).toBeVisible();
  saved = { attemptedAt: observedAt, gap: "account-unverified", reading: null };
  await page.getByRole("link", { name: "Infrastructure", exact: true }).click();
  await expect(storage.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(storage).toContainText(
    "Always Free account eligibility could not be verified.",
  );
  await expect(storage.locator(`time[datetime="${observedAt}"]`)).toBeVisible();
  await expect(storage.getByText("Remaining allowance")).toHaveCount(0);

  saved = { attemptedAt: observedAt, gap: "oci-unavailable", reading: null };
  await refreshAllowances(page).click();
  await expect(storage).toContainText(
    "OCI could not provide a storage reading.",
  );
});

test("OCI reported bytes without an accounting cutoff leave remaining allowance unknown", async ({
  page,
}) => {
  const observed = storageReading(19_000_000_000);
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({
      json: {
        ...observed,
        gap: "accounting-cutoff-unverified",
        reading: { ...observed.reading, accountingCutoff: null },
      },
    }),
  );
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  await expect(
    storage.getByRole("status").getByText("Unknown", { exact: true }),
  ).toBeVisible();
  await expect(storage.getByText("19 GB", { exact: true })).toBeVisible();
  await expect(
    storage.getByText("Remaining allowance", { exact: true }),
  ).toBeVisible();
  await expect(storage.getByText("Near limit")).toHaveCount(0);
});

test("reported-only bytes stay visible and headroom stays unknown when the observation becomes stale", async ({
  page,
}) => {
  const observed = storageReading(19_000_000_000);
  const reported = {
    ...observed,
    gap: "accounting-cutoff-unverified",
    reading: { ...observed.reading, accountingCutoff: null },
  };
  let saved: unknown = reported;
  let unavailable = false;
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill(unavailable ? { status: 503 } : { json: saved }),
  );
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  const refresh = refreshAllowances(page);
  const status = storage.getByRole("status");

  await expect(status.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(storage.getByText("19 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("Near limit")).toHaveCount(0);

  saved = { ...reported, gap: "oci-unavailable" };
  await refresh.click();
  await expect(status.getByText("Stale", { exact: true })).toBeVisible();
  await expect(status).toContainText(
    "OCI could not provide a storage reading.",
  );
  await expect(storage.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(storage.getByText("19 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("Near limit")).toHaveCount(0);

  saved = reported;
  await refresh.click();
  await expect(status.getByText("Unknown", { exact: true })).toBeVisible();
  unavailable = true;
  await refresh.click();
  await expect(status.getByText("Stale", { exact: true })).toBeVisible();
  await expect(status).toContainText(
    "Saved OCI storage evidence could not be read.",
  );
  await expect(storage.getByText("Unknown", { exact: true })).toBeVisible();

  unavailable = false;
  await refresh.click();
  await expect(status.getByText("Unknown", { exact: true })).toBeVisible();
  await page.clock.fastForward(2 * 60 * 60 * 1000 + 1);
  await expect(status.getByText("Stale", { exact: true })).toBeVisible();
  await expect(status).toContainText("The saved OCI reading has expired.");
  await expect(storage.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(storage.getByText("19 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("Near limit")).toHaveCount(0);
});

test("a pending collection keeps its previous observation and becomes stale at its own deadline", async ({
  page,
}) => {
  const attemptedAt = "2026-11-28T14:15:00.000Z";
  const startedAt = "2026-11-28T14:17:00.000Z";
  const overdueAt = "2026-11-28T14:17:10.000Z";
  const previous = storageReading();
  const provenance = {
    lastSettledAttemptAt: observedAt,
    pending: { startedAt, overdueAt },
  };
  let saved: unknown = {
    ...previous,
    attemptedAt,
    provenance,
    monthly: {
      requests: {
        gap: null,
        reading: {
          sku: "B91627",
          used: 40_000,
          source: "OCI Usage API",
          coverage: "complete",
          periodStart: "2026-11-01T00:00:00.000Z",
          periodEnd: "2026-12-01T00:00:00.000Z",
          observedAt,
          respondedAt,
          reportedThrough: cutoffAt,
          accountingCutoff: cutoffAt,
          expiresAt,
        },
      },
      outbound: { gap: "usage-coverage-unverified", reading: null },
    },
  };
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({ json: saved }),
  );
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  const status = storage.getByRole("status");
  const requests = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });

  await expect(status.getByText("Current", { exact: true })).toBeVisible();
  await expect(requests.getByRole("status")).toContainText("Current");
  await expect(requests).toContainText("10,000 requests");
  await expect(collectionStatus(page)).toContainText("Collection pending.");
  await expect(
    storage.getByText("Previous observation", { exact: true }),
  ).toBeVisible();
  await expect(storage.getByText("16 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("Last settled collection slot")).toBeVisible();
  await expect(
    storage.locator(`time[datetime="${attemptedAt}"]`),
  ).toBeVisible();
  await expect(storage.locator(`time[datetime="${startedAt}"]`)).toBeVisible();
  await expect(storage.locator(`time[datetime="${cutoffAt}"]`)).toBeVisible();
  await expect(storage.locator(`time[datetime="${expiresAt}"]`)).toBeVisible();

  await page.clock.pauseAt(new Date(startedAt));
  await page.clock.runFor(9_999);
  await expect(collectionStatus(page)).toContainText("Collection pending.");
  await page.clock.runFor(20);
  await expect(collectionStatus(page)).toHaveText("Collection overdue.");
  await expect(status.getByText("Stale", { exact: true })).toBeVisible();
  await expect(requests.getByRole("status")).toContainText("Stale");
  await expect(requests).toHaveAccessibleDescription("Collection overdue.");
  await expect(requests).toContainText("Unknown");
  await expect(requests).not.toContainText("threshold reached");
  await expect(
    storage.getByText("Previous observation", { exact: true }),
  ).toBeVisible();
  await expect(storage.getByText("4 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(storage.getByText("16 GB", { exact: true })).toHaveCount(0);
  await expect(storage.locator(`time[datetime="${cutoffAt}"]`)).toBeVisible();
  await expect(storage.locator(`time[datetime="${expiresAt}"]`)).toBeVisible();

  await page.clock.resume();
  saved = {
    ...previous,
    attemptedAt,
    provenance: { lastSettledAttemptAt: attemptedAt, pending: null },
    reading: {
      ...previous.reading,
      usedBytes: 19_000_000_000,
      observedAt: startedAt,
    },
  };
  await refreshAllowances(page).click();
  await expect(collectionStatus(page)).toHaveCount(0);
  await expect(status.getByText("Current", { exact: true })).toBeVisible();
  await expect(storage.getByText("19 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("Near limit")).toBeVisible();
});

test("a new pending slot preserves the stale status of an overdue collection's previous observation", async ({
  page,
}) => {
  const previous = storageReading(19_000_000_000);
  const reading = {
    ...previous.reading,
    accountingCutoff: respondedAt,
    expiresAt: "2026-11-28T16:01:00.000Z",
  };
  const firstClaim = "2026-11-28T15:00:00.000Z";
  const nextClaim = "2026-11-28T16:00:00.000Z";
  let saved: unknown = {
    attemptedAt: firstClaim,
    gap: null,
    reading,
    provenance: {
      lastSettledAttemptAt: observedAt,
      pending: { startedAt: firstClaim, overdueAt: "2026-11-28T15:00:10.000Z" },
    },
  };
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({ json: saved }),
  );
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  const status = storage.getByRole("status");
  await expect(status.getByText("Current", { exact: true })).toBeVisible();
  await expect(storage.getByText("Near limit")).toBeVisible();
  await page.clock.pauseAt(new Date(firstClaim));
  await page.clock.runFor(10_020);
  await expect(collectionStatus(page)).toContainText("Collection overdue.");
  await expect(status.getByText("Stale", { exact: true })).toBeVisible();

  saved = {
    attemptedAt: nextClaim,
    gap: null,
    reading,
    provenance: {
      lastSettledAttemptAt: observedAt,
      pending: {
        startedAt: nextClaim,
        overdueAt: "2026-11-28T16:00:10.000Z",
        previousObservationStale: true,
      },
    },
  };
  await page.clock.setSystemTime(new Date(nextClaim));
  await page.clock.resume();
  await refreshAllowances(page).click();
  await expect(collectionStatus(page)).toContainText("Collection pending.");
  await expect(status.getByText("Stale", { exact: true })).toBeVisible();
  await expect(storage.getByText("Previous observation")).toBeVisible();
  await expect(storage.getByText("19 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(storage.getByText("1 GB", { exact: true })).toHaveCount(0);
  await expect(storage.getByText("Near limit")).toHaveCount(0);
  await expect(
    storage.locator(`time[datetime="${reading.expiresAt}"]`),
  ).toBeVisible();
  await expect(storage.getByText("Last settled collection slot")).toBeVisible();
});

test("a legacy unsettled slot shows an unknown outcome without treating prior usage as current", async ({
  page,
}) => {
  const settled = storageReading(19_000_000_000);
  const attemptedAt = "2026-11-28T15:00:00.000Z";
  let saved: unknown = { ...settled, attemptedAt };
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({ json: saved }),
  );
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  const status = storage.getByRole("status");
  const refresh = refreshAllowances(page);

  await expect(collectionStatus(page)).toContainText(
    "Collection outcome unknown.",
  );
  await expect(status.getByText("Stale", { exact: true })).toBeVisible();
  await expect(storage.getByText("Unsettled collection slot")).toBeVisible();
  await expect(storage.getByText("Previous observation")).toBeVisible();
  await expect(storage.getByText("19 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(storage.getByText("1 GB", { exact: true })).toHaveCount(0);
  await expect(storage.getByText("Near limit")).toHaveCount(0);

  saved = { attemptedAt, gap: null, reading: null };
  await refresh.click();
  await expect(status.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(collectionStatus(page)).toContainText(
    "Collection outcome unknown.",
  );
  await expect(storage.getByText("Previous observation")).toHaveCount(0);

  saved = settled;
  await refresh.click();
  await expect(status.getByText("Current", { exact: true })).toBeVisible();
  await expect(storage.getByText("1 GB", { exact: true })).toBeVisible();
  await expect(storage.getByText("Near limit")).toBeVisible();
});

test("the storage deadline still takes effect after the browser clock moves backward", async ({
  page,
}) => {
  const attemptedAt = observedAt;
  const overdueAt = "2026-11-28T14:12:10.000Z";
  const previous = storageReading();
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({
      json: {
        ...previous,
        attemptedAt,
        provenance: {
          lastSettledAttemptAt: cutoffAt,
          pending: { startedAt: attemptedAt, overdueAt },
        },
      },
    }),
  );
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  const status = storage.getByRole("status");
  await expect(status.getByText("Current", { exact: true })).toBeVisible();

  await page.clock.pauseAt(new Date("2026-11-28T14:12:05.000Z"));
  await page.clock.setSystemTime(new Date(observedAt));
  await page.clock.runFor(5_020);
  await expect(collectionStatus(page)).toContainText("Collection pending.");

  await page.clock.runFor(5_000);
  await expect(collectionStatus(page)).toContainText("Collection overdue.");
  await expect(status.getByText("Stale", { exact: true })).toBeVisible();
  await expect(storage.getByText("16 GB", { exact: true })).toHaveCount(0);
});

for (const status of [401, 403]) {
  test(`OCI storage access denial ${status} clears the owner session and its protected Infrastructure data`, async ({
    page,
  }) => {
    let denied = false;
    let usedBytes = 4_000_000_000;
    await page.route("**/api/inventory/oci-storage", (route) =>
      route.fulfill(denied ? { status } : { json: storageReading(usedBytes) }),
    );
    await openInfrastructure(page);
    await connect(page);
    const storage = storagePanel(page);
    const inventoryItem = page.getByRole("heading", { name: "Alpha bucket" });
    const hostingRefresh = page.getByLabel("Refresh usage from summary");
    await expect(storage.getByText("4 GB", { exact: true })).toBeVisible();
    await expect(inventoryItem).toBeVisible();
    await expect(hostingRefresh).toBeVisible();

    denied = true;
    await refreshAllowances(page).click();
    await expect(storage).toHaveCount(0);
    await expect(inventoryItem).toHaveCount(0);
    await expect(hostingRefresh).toHaveCount(0);

    if (status === 401) {
      await expect(page.getByRole("alert")).toContainText("Access denied");
      denied = false;
      usedBytes = 8_000_000_000;
      await connect(page);
      await expect(storage.getByText("8 GB", { exact: true })).toBeVisible();
      await expect(storage.getByText("4 GB", { exact: true })).toHaveCount(0);
    } else {
      await expect(page.getByRole("alert")).toContainText(
        "configured Berth URL",
      );
    }
  });
}

test("monthly OCI warnings and rollover are independent from storage and transfer", async ({
  page,
}) => {
  const checkTime = "2026-11-30T23:55:00.000Z";
  const periodStart = "2026-11-01T00:00:00.000Z";
  const periodEnd = "2026-12-01T00:00:00.000Z";
  const cutoff = "2026-11-30T23:54:00.000Z";
  let used = 39_999;
  let qualifiedOutbound = false;
  let lastReadMethod = "";
  await page.clock.install({ time: new Date(checkTime) });
  await page.route(/\/api\/inventory\?/, (route) =>
    route.fulfill({ json: inventoryPage([verified]) }),
  );
  await page.route("**/api/inventory/oci-storage", (route) => {
    lastReadMethod = route.request().method();
    const storage = storageReading();
    const hasCutoff = {
      source: "OCI Usage API",
      coverage: "complete",
      periodStart,
      periodEnd,
      observedAt: checkTime,
      respondedAt: checkTime,
      reportedThrough: cutoff,
      accountingCutoff: cutoff,
      expiresAt: periodEnd,
    };
    return route.fulfill({
      json: {
        attemptedAt: checkTime,
        gap: null,
        reading: {
          ...storage.reading,
          observedAt: checkTime,
          respondedAt: checkTime,
          accountingCutoff: cutoff,
          expiresAt: "2026-12-01T01:00:00.000Z",
        },
        monthly: {
          requests: {
            gap: qualifiedOutbound ? "oci-unavailable" : null,
            reading: { ...hasCutoff, sku: "B91627", used },
          },
          outbound: qualifiedOutbound
            ? {
                gap: null,
                reading: { ...hasCutoff, sku: "B88327", used: 9_500_000 },
              }
            : { gap: "usage-coverage-unverified", reading: null },
        },
      },
    });
  });
  await page.goto("/");
  await connect(page);

  const storage = storagePanel(page);
  const requests = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });
  const outbound = page.getByRole("region", { name: "OCI outbound transfer" });
  await expect(storage.getByRole("status")).toContainText("Current");
  await expect(requests.getByRole("status")).toContainText("Current");
  await expect(outbound.getByRole("status")).toContainText("Unknown");
  await expect(outbound).toContainText("Advisory");
  await expect(requests).toContainText("10,001 requests");
  await expect(requests).not.toContainText("threshold reached");
  await expect(
    requests.locator(`time[datetime="${periodStart}"]`),
  ).toBeVisible();
  const refresh = refreshAllowances(page);
  for (const [amount, band] of [
    [40_000, 80],
    [47_500, 95],
    [50_000, 100],
  ] as const) {
    used = amount;
    await refresh.click();
    await expect(requests).toContainText(`${band}% threshold reached`);
  }
  qualifiedOutbound = true;
  await refresh.click();
  await expect(outbound.getByRole("status")).toContainText("Current");
  await expect(outbound).toContainText("North America, Europe and UK");
  await expect(outbound).toContainText("500 GB");
  await expect(outbound).toContainText("95% threshold reached");
  await expect(requests.getByRole("status")).toContainText("Stale");
  await expect(requests).not.toContainText("threshold reached");
  expect(lastReadMethod).toBe("GET");
  await page.clock.fastForward(5 * 60_000);
  await expect(requests.getByRole("status")).toContainText("Stale");
  await expect(requests).toContainText("Previous billing period");
  await expect(requests).not.toContainText("threshold reached");
  await expect(storage.getByRole("status")).toContainText("Current");
  await expect(outbound.getByRole("status")).toContainText("Stale");
  await expect(outbound).not.toContainText("threshold reached");
});

test("monthly OCI headroom waits for the billing month and observation without another read", async ({
  page,
}) => {
  const november = "2026-11-30T23:59:55.000Z";
  const december = "2026-12-01T00:00:00.000Z";
  const decemberObservation = "2026-12-01T00:00:03.000Z";
  const novemberObservation = "2026-11-30T23:59:57.000Z";
  const fixture = {
    ...storageReading(),
    monthly: {
      requests: {
        gap: null,
        reading: {
          sku: "B91627",
          used: 0,
          source: "OCI Usage API",
          coverage: "complete",
          periodStart: december,
          periodEnd: "2027-01-01T00:00:00.000Z",
          observedAt: decemberObservation,
          respondedAt: "2026-12-01T00:00:01.000Z",
          reportedThrough: "2026-12-01T00:00:01.000Z",
          accountingCutoff: "2026-12-01T00:00:01.000Z",
          expiresAt: "2026-12-01T00:00:05.000Z",
        },
      },
      outbound: {
        gap: null,
        reading: {
          sku: "B88327",
          used: 9_500_000,
          source: "OCI Usage API",
          coverage: "complete",
          periodStart: "2026-11-01T00:00:00.000Z",
          periodEnd: december,
          observedAt: novemberObservation,
          respondedAt: novemberObservation,
          reportedThrough: "2026-11-30T23:59:56.000Z",
          accountingCutoff: "2026-11-30T23:59:56.000Z",
          expiresAt: december,
        },
      },
    },
  };
  const requestsSent: string[] = [];
  page.on("request", (request) => {
    if (/\/api\/inventory\/oci-storage|oraclecloud\.com/.test(request.url())) {
      requestsSent.push(
        `${request.method()} ${new URL(request.url()).pathname}`,
      );
    }
  });
  await page.clock.install({ time: new Date(Date.parse(november) - 30_000) });
  await page.route(/\/api\/inventory\?/, (route) =>
    route.fulfill({ json: inventoryPage([verified]) }),
  );
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({ json: fixture }),
  );
  await page.goto("/");
  await connect(page);

  const requests = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });
  const outbound = page.getByRole("region", { name: "OCI outbound transfer" });
  await expect(
    requests.getByText("OCI Usage API", { exact: true }),
  ).toBeVisible();
  await page.clock.pauseAt(new Date(november));
  await expect(requests.getByRole("status")).toContainText("Unknown");
  await expect(outbound.getByRole("status")).toContainText("Unknown");
  await expect(outbound).not.toContainText("threshold reached");
  // Chromium renders the timer's update on its next frame.
  await page.clock.runFor(1_999);
  await expect(outbound.getByRole("status")).toContainText("Unknown");
  await page.clock.runFor(21);
  await expect(outbound.getByRole("status")).toContainText("Current");
  await expect(outbound).toContainText("95% threshold reached");
  await page.clock.runFor(3_000);
  await expect(outbound.getByRole("status")).toContainText(
    "Previous billing period",
  );
  await expect(outbound).not.toContainText("threshold reached");
  await expect(requests.getByRole("status")).toContainText("Unknown");
  await page.clock.runFor(2_979);
  await expect(requests.getByRole("status")).toContainText("Unknown");
  await page.clock.runFor(21);
  await expect(requests.getByRole("status")).toContainText("Current");
  await expect(requests).toContainText("50,000 requests");
  await page.clock.runFor(1_979);
  await expect(requests.getByRole("status")).toContainText("Current");
  await page.clock.runFor(21);
  await expect(requests.getByRole("status")).toContainText("expired");
  expect(requestsSent).toEqual(["GET /api/inventory/oci-storage"]);

  await page.clock.setSystemTime(new Date(novemberObservation));
  await page.clock.resume();
  await refreshAllowances(page).click();
  await expect(refreshAllowances(page)).toBeEnabled();
  await expect(outbound.getByRole("status")).toContainText(
    "Previous billing period",
  );
  await expect(outbound).not.toContainText("threshold reached");
  expect(requestsSent).toEqual(Array(2).fill("GET /api/inventory/oci-storage"));
});

test("observed monthly expiry and collection overdue survive clock rollback and the same saved read", async ({
  page,
}) => {
  const attemptedAt = "2026-11-28T14:12:02.000Z";
  const requestExpiry = "2026-11-28T14:12:10.000Z";
  const claimDeadline = "2026-11-28T14:12:12.000Z";
  const outboundExpiry = "2026-11-28T14:12:18.000Z";
  const complete = {
    source: "OCI Usage API",
    coverage: "complete",
    periodStart: "2026-11-01T00:00:00.000Z",
    periodEnd: "2026-12-01T00:00:00.000Z",
    observedAt,
    respondedAt,
    reportedThrough: cutoffAt,
    accountingCutoff: cutoffAt,
  };
  const pending = {
    ...storageReading(),
    attemptedAt,
    provenance: {
      lastSettledAttemptAt: observedAt,
      pending: { startedAt: attemptedAt, overdueAt: claimDeadline },
    },
    monthly: {
      requests: {
        gap: null,
        reading: {
          ...complete,
          sku: "B91627",
          expiresAt: requestExpiry,
          used: 49_000,
        },
      },
      outbound: {
        gap: null,
        reading: {
          ...complete,
          sku: "B88327",
          expiresAt: outboundExpiry,
          used: 9_500_000,
        },
      },
    },
  };
  let saved: unknown = pending;
  const requestsSent: string[] = [];
  page.on("request", (request) => {
    if (/\/api\/inventory\/oci-storage|oraclecloud\.com/.test(request.url())) {
      requestsSent.push(
        `${request.method()} ${new URL(request.url()).pathname}`,
      );
    }
  });
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({ json: saved }),
  );
  await openInfrastructure(page);
  await connect(page);
  const requests = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });
  const outbound = page.getByRole("region", { name: "OCI outbound transfer" });
  await expect(requests).toContainText("95% threshold reached");
  await expect(outbound).toContainText("95% threshold reached");
  await expect(collectionStatus(page)).toContainText("Collection pending.");

  await page.clock.pauseAt(new Date(attemptedAt));
  await page.clock.runFor(8_020);
  await expect(requests.getByRole("status")).toContainText("expired");
  await expect(outbound).toContainText("95% threshold reached");
  await page.clock.setSystemTime(new Date(attemptedAt));
  // The claim's staggered timer fires early after rollback and must re-arm.
  await page.clock.runFor(2_050);
  await expect(collectionStatus(page)).toContainText("Collection pending.");
  await expect(requests.getByRole("status")).toContainText("expired");
  await expect(requests).not.toContainText("threshold reached");

  await page.clock.runFor(8_000);
  await expect(collectionStatus(page)).toContainText("Collection overdue.");
  await expect(outbound).not.toContainText("threshold reached");
  await page.clock.setSystemTime(new Date(attemptedAt));
  await page.clock.runFor(6_050);
  await expect(collectionStatus(page)).toContainText("Collection overdue.");
  await expect(requests.getByRole("status")).toContainText("expired");
  expect(requestsSent).toEqual(["GET /api/inventory/oci-storage"]);

  await page.clock.resume();
  await refreshAllowances(page).click();
  await expect(refreshAllowances(page)).toBeEnabled();
  await expect(collectionStatus(page)).toContainText("Collection overdue.");
  await expect(requests.getByRole("status")).toContainText("expired");
  await expect(requests).not.toContainText("threshold reached");
  await expect(outbound).not.toContainText("threshold reached");
  expect(requestsSent).toEqual(Array(2).fill("GET /api/inventory/oci-storage"));

  saved = {
    ...pending,
    gap: "oci-unavailable",
    provenance: { lastSettledAttemptAt: attemptedAt, pending: null },
    monthly: {
      ...pending.monthly,
      requests: {
        gap: null,
        reading: {
          ...pending.monthly.requests.reading,
          expiresAt: "2026-11-28T14:12:11.000Z",
          used: 42_000,
        },
      },
      outbound: { ...pending.monthly.outbound, gap: "oci-unavailable" },
    },
  };
  await refreshAllowances(page).click();
  await expect(collectionStatus(page)).toHaveCount(0);
  await expect(requests.getByRole("status")).toContainText("Current");
  await expect(requests).toContainText("8,000 requests");
  await expect(outbound.getByRole("status")).toContainText("Stale");
});

test("pending monthly evidence dates each last settled gap separately from the previous observation", async ({
  page,
}) => {
  const latestSlot = "2026-11-28T14:12:02.000Z";
  const lastSettledSlot = "2026-11-28T14:11:00.000Z";
  const pending = {
    startedAt: latestSlot,
    overdueAt: "2026-11-28T14:12:12.000Z",
  };
  const fixture = {
    ...storageReading(),
    attemptedAt: latestSlot,
    provenance: { lastSettledAttemptAt: lastSettledSlot, pending },
    monthly: {
      requests: {
        gap: "oci-unavailable",
        reading: {
          sku: "B91627",
          used: 40_000,
          source: "OCI Usage API",
          coverage: "complete",
          periodStart: "2026-11-01T00:00:00.000Z",
          periodEnd: "2026-12-01T00:00:00.000Z",
          observedAt: respondedAt,
          respondedAt,
          reportedThrough: cutoffAt,
          accountingCutoff: cutoffAt,
          expiresAt: "2026-11-28T14:10:00.000Z",
        },
      },
      outbound: {
        gap: "outbound-scope-unverified",
        reading: {
          sku: "B88327",
          used: 9_500_000,
          source: "OCI Usage API",
          coverage: "complete",
          periodStart: "2026-10-01T00:00:00.000Z",
          periodEnd: "2026-11-01T00:00:00.000Z",
          observedAt: "2026-10-31T23:55:00.000Z",
          respondedAt: "2026-10-31T23:55:00.000Z",
          reportedThrough: "2026-10-31T23:55:00.000Z",
          accountingCutoff: "2026-10-31T23:55:00.000Z",
          expiresAt: "2026-11-01T00:00:00.000Z",
        },
      },
    },
  };
  let saved: unknown = fixture;
  let unavailable = false;
  await page.route("**/api/inventory/oci-storage", (route) =>
    unavailable
      ? route.fulfill({ status: 503 })
      : route.fulfill({ json: saved }),
  );
  await openInfrastructure(page);
  await connect(page);
  const requests = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });
  const outbound = page.getByRole("region", { name: "OCI outbound transfer" });
  await expect(collectionStatus(page)).toContainText("Collection pending.");
  await expect(requests.getByRole("status")).toContainText("expired");
  await expect(requests).toContainText("Previous observation");
  await expect(
    requests.locator(`time[datetime="${respondedAt}"]`).first(),
  ).toBeVisible();
  await expect(requests).toContainText(
    "Last settled result OCI could not provide a monthly usage reading.",
  );
  await expect(
    requests.locator(`time[datetime="${lastSettledSlot}"]`),
  ).toBeVisible();
  await expect(outbound).toContainText(
    "Last settled result OCI reported multiple outbound pricing zones.",
  );
  await expect(
    outbound.locator(`time[datetime="${lastSettledSlot}"]`),
  ).toBeVisible();
  await expect(outbound.getByRole("status")).not.toContainText(
    "multiple outbound pricing zones",
  );

  unavailable = true;
  await refreshAllowances(page).click();
  await expect(storagePanel(page).getByRole("status")).toContainText(
    "Saved OCI storage evidence could not be read.",
  );
  await expect(requests.getByRole("status")).toContainText("expired");
  await expect(outbound.getByRole("status")).toContainText(
    "Previous billing period.",
  );
  await expect(collectionStatus(page)).toContainText("Collection pending.");
  await expect(requests).toContainText(
    "Last settled result OCI could not provide a monthly usage reading.",
  );
  await expect(
    page.getByText("Saved OCI monthly evidence could not be read.", {
      exact: true,
    }),
  ).toHaveCount(1);

  unavailable = false;
  saved = {
    ...fixture,
    provenance: {
      lastSettledAttemptAt: null,
      pending: { startedAt: null, overdueAt: null },
    },
  };
  await refreshAllowances(page).click();
  await expect(collectionStatus(page)).toContainText(
    "Collection outcome unknown.",
  );
  await expect(requests).not.toContainText("Last settled result");
  await expect(outbound).not.toContainText("multiple outbound pricing zones");
  await expect(requests.getByRole("status")).toContainText("expired");
});

test("an advisory outbound limit requires one applicable zone independently of the cutoff", async ({
  page,
}) => {
  const reported = reportedOutboundSnapshot;
  let saved: unknown = reported;
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({ json: saved }),
  );
  await openInfrastructure(page);
  await connect(page);
  const outbound = page.getByRole("region", { name: "OCI outbound transfer" });
  const applicable = outbound
    .locator("dt", { hasText: "Applicable outbound allowance" })
    .locator("+ dd");
  const remaining = outbound
    .locator("dt", { hasText: "Remaining allowance" })
    .locator("+ dd");
  await expect(applicable).toHaveText("10,000 GB");
  await expect(remaining).toHaveText("Unknown");
  await expect(
    outbound.locator("dt", { hasText: /^Origin zone$/ }).locator("+ dd"),
  ).toHaveText("APAC, Japan and South America");
  await expect(outbound).toContainText("9,876.543 GB");
  await expect(outbound).not.toContainText("threshold reached");

  saved = {
    ...reported,
    monthly: {
      ...reported.monthly,
      outbound: {
        ...reported.monthly.outbound,
        gap: "outbound-scope-unverified",
      },
    },
  };
  await refreshAllowances(page).click();
  await expect(applicable).toHaveText("Unknown");
  await expect(remaining).toHaveText("Unknown");
  await expect(
    outbound.locator("dt", { hasText: "Reported origin zone" }).locator("+ dd"),
  ).toHaveText("APAC, Japan and South America");
  await expect(outbound).toContainText("9,876.543 GB");
  await expect(outbound.getByRole("status")).toContainText(
    "multiple outbound pricing zones",
  );
  await expect(outbound).not.toContainText("threshold reached");
});

test("an owner supplies the missing meter once and an automatic reading can regain priority", async ({
  page,
}) => {
  const tenancy = "ocid1.tenancy.oc1..allowancesfixture";
  let ownerEvidence: unknown;
  let automatic = false;
  let automaticGap = "accounting-cutoff-unverified";
  let uploads = 0;
  const finishSave = Promise.withResolvers<void>();
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({
      json: {
        ...(automatic
          ? storageReading()
          : {
              attemptedAt: observedAt,
              gap: automaticGap,
              reading: null,
            }),
        ownerEvidenceTarget: tenancy,
        ownerEvidenceServerTime: observedAt,
        ...(ownerEvidence ? { ownerEvidence: { storage: ownerEvidence } } : {}),
      },
    }),
  );
  await page.route("**/api/oci-allowance-evidence", async (route) => {
    uploads++;
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers().authorization).toBe(`Bearer ${token}`);
    const submission = route.request().postDataJSON();
    expect(submission).toEqual({
      meter: "storage",
      tenancy,
      unit: "bytes",
      amount: "16500000000",
      zeroVerified: false,
      coverage: "complete",
      evidenceSource: "oci-console",
      observedAt,
      accountingCutoff: cutoffAt,
    });
    const { tenancy: _tenancy, ...saved } = submission;
    ownerEvidence = { ...saved, source: "owner", expiresAt };
    await finishSave.promise;
    return route.fulfill({ json: { saved: true } });
  });
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  await expect(storage.getByText(tenancy, { exact: true })).toBeVisible();
  await storage.getByLabel("Used bytes").fill("16500000000");
  await storage.getByLabel("Evidence source").selectOption("oci-console");
  await storage.getByLabel("Observation time (UTC)").fill(observedAt);
  await storage.getByLabel("Accounting cutoff (UTC)").fill(cutoffAt);
  await storage.getByLabel("I verified complete coverage").check();
  const storageSave = storage.getByRole("button", { name: "Save reading" });
  const requests = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });
  const requestSave = requests.getByRole("button", { name: "Save reading" });
  await expect(requestSave).toBeEnabled();
  await storageSave.click();
  try {
    await expect(storage.getByText("Saving owner evidence…")).toBeVisible();
    await expect(storageSave).toBeDisabled();
    await expect(requestSave).toBeDisabled();
    await expect(requests.getByText("Saving owner evidence…")).toHaveCount(0);
  } finally {
    finishSave.resolve();
  }
  await expect(storage.getByText("Owner evidence · OCI Console")).toBeVisible();
  await expect(requestSave).toBeEnabled();
  await expect(storage.getByText("3.5 GB", { exact: true })).toBeVisible();
  await expect(
    storage.getByRole("button", { name: "Save reading" }),
  ).toHaveCount(0);
  await refreshAllowances(page).click();
  await expect(storage.getByText("Owner evidence · OCI Console")).toBeVisible();
  expect(uploads).toBe(1);
  automaticGap = "account-unverified";
  await refreshAllowances(page).click();
  const staleOwner = storage.getByRole("region", {
    name: "Previous owner observation",
  });
  await expect(staleOwner).toContainText(
    "Always Free account eligibility could not be verified.",
  );
  await expect(storage.getByText("Unknown", { exact: true })).toBeVisible();
  await expect(storage.getByText("3.5 GB", { exact: true })).toHaveCount(0);
  automatic = true;
  await refreshAllowances(page).click();
  await expect(storage.getByText("OCI", { exact: true })).toBeVisible();
  await expect(storage.getByText("16 GB", { exact: true })).toBeVisible();
});

test("expired owner evidence leaves later reported usage and its gap visible", async ({
  page,
}) => {
  const ownerObservedAt = "2026-11-28T11:30:00.000Z";
  const ownerExpiry = "2026-11-28T13:00:00.000Z";
  const autoStorage = storageReading(19_000_000_000);
  const owner = {
    source: "owner",
    coverage: "complete",
    zeroVerified: false,
    evidenceSource: "oci-console",
    observedAt: ownerObservedAt,
    accountingCutoff: "2026-11-28T11:00:00.000Z",
    expiresAt: ownerExpiry,
  };
  const period = {
    periodStart: "2026-11-01T00:00:00.000Z",
    periodEnd: "2026-12-01T00:00:00.000Z",
  };
  let unavailable = false;
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill(
      unavailable
        ? { status: 503 }
        : {
            json: {
              ...autoStorage,
              gap: "accounting-cutoff-unverified",
              reading: { ...autoStorage.reading, accountingCutoff: null },
              monthly: {
                requests: {
                  gap: "accounting-cutoff-unverified",
                  reading: {
                    ...period,
                    sku: "B91627",
                    used: 47_000,
                    source: "OCI Usage API",
                    coverage: "partial",
                    observedAt,
                    respondedAt,
                    reportedThrough: cutoffAt,
                    accountingCutoff: null,
                    expiresAt,
                  },
                },
                outbound: { gap: "outbound-scope-unverified", reading: null },
              },
              ownerEvidence: {
                storage: {
                  ...owner,
                  meter: "storage",
                  unit: "bytes",
                  amount: "18000000000",
                },
                requests: {
                  ...owner,
                  ...period,
                  meter: "requests",
                  unit: "requests",
                  amount: "46000",
                },
              },
            },
          },
    ),
  );
  await openInfrastructure(page);
  await connect(page);
  const storage = storagePanel(page);
  const requests = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });
  await expect(storage.getByText("19 GB", { exact: true })).toBeVisible();
  await expect(
    requests.getByText("47,000 requests", { exact: true }),
  ).toBeVisible();
  await expect(storage).toContainText(
    "OCI reports usage without an accounting cutoff.",
  );
  await expect(requests).toContainText(
    "OCI reports usage without a verified accounting cutoff.",
  );
  for (const meter of [storage, requests]) {
    const ownerObservation = meter.getByRole("region", {
      name: "Previous owner observation",
    });
    await expect(ownerObservation).toContainText(
      "Owner evidence · OCI Console",
    );
    await expect(ownerObservation).toContainText(
      "The saved owner reading has expired.",
    );
    await expect(
      ownerObservation.locator(`time[datetime="${ownerObservedAt}"]`),
    ).toBeVisible();
    await expect(
      meter.getByText("Unknown", { exact: true }).first(),
    ).toBeVisible();
    await expect(meter).not.toContainText("threshold reached");
  }

  unavailable = true;
  await refreshAllowances(page).click();
  await expect(storage).toContainText(
    "Saved OCI storage evidence could not be read.",
  );
  await expect(
    page.getByText("Saved OCI monthly evidence could not be read."),
  ).toBeVisible();
  await expect(storage).toContainText("The saved owner reading has expired.");
  await expect(requests).toContainText("The saved owner reading has expired.");
});

test("owner requests stay current during collection and become stale at the UTC billing rollover", async ({
  page,
}) => {
  const beforeRollover = "2026-11-30T23:59:55.000Z";
  const periodEnd = "2026-12-01T00:00:00.000Z";
  await page.clock.install({ time: new Date(beforeRollover) });
  await page.route(/\/api\/inventory\?/, (route) =>
    route.fulfill({ json: inventoryPage([verified]) }),
  );
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({
      json: {
        attemptedAt: beforeRollover,
        gap: "oci-unavailable",
        reading: null,
        provenance: {
          lastSettledAttemptAt: observedAt,
          pending: {
            startedAt: beforeRollover,
            overdueAt: "2026-12-01T00:00:05.000Z",
          },
        },
        ownerEvidenceTarget: "ocid1.tenancy.oc1..allowancesfixture",
        ownerEvidenceServerTime: beforeRollover,
        ownerEvidence: {
          requests: {
            meter: "requests",
            unit: "requests",
            periodStart: "2026-11-01T00:00:00.000Z",
            periodEnd,
            coverage: "complete",
            amount: "48000",
            zeroVerified: false,
            evidenceSource: "oci-usage-report",
            source: "owner",
            observedAt: "2026-11-30T23:55:00.000Z",
            accountingCutoff: "2026-11-30T22:00:00.000Z",
            expiresAt: periodEnd,
          },
        },
      },
    }),
  );
  await page.goto("/");
  await connect(page);
  const requestPanel = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });
  await expect(requestPanel.getByRole("status")).toContainText("Current");
  await expect(requestPanel).toContainText("2,000 requests");
  await expect(requestPanel).toContainText("95% threshold reached");
  await expect(
    requestPanel.getByRole("button", { name: "Save reading" }),
  ).toHaveCount(0);
  await page.clock.fastForward(6_000);
  await expect(
    requestPanel.getByRole("region", { name: "Previous owner observation" }),
  ).toContainText("Previous billing period.");
  await expect(requestPanel).toContainText("Owner evidence · OCI usage report");
  await expect(requestPanel).toContainText("Unknown");
  await expect(requestPanel).not.toContainText("threshold reached");
  await expect(
    requestPanel.getByRole("button", { name: "Save reading" }),
  ).toHaveCount(0);
  await page.clock.fastForward(5_000);
  await expect(
    requestPanel.getByText("Use period-to-date coverage from Dec 1, 2026", {
      exact: false,
    }),
  ).toBeVisible();
});

test("monthly owner evidence uses the server month and the original UTC observation despite browser skew", async ({
  page,
}) => {
  const serverTime = "2026-12-01T00:03:00.000Z";
  const priorObservation = "2026-11-30T23:57:00.000Z";
  const currentObservation = "2026-12-01T00:02:00.000Z";
  let ownerEvidence: unknown;
  const submittedPeriods: Array<[string, string]> = [];
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({
      json: {
        attemptedAt: null,
        gap: null,
        reading: null,
        ownerEvidenceTarget: "ocid1.tenancy.oc1..allowancesfixture",
        ownerEvidenceServerTime: serverTime,
        ...(ownerEvidence
          ? { ownerEvidence: { requests: ownerEvidence } }
          : {}),
      },
    }),
  );
  await page.route("**/api/oci-allowance-evidence", (route) => {
    const { tenancy: _tenancy, ...submission } = route.request().postDataJSON();
    submittedPeriods.push([submission.periodStart, submission.periodEnd]);
    if (submission.observedAt === priorObservation) {
      return route.fulfill({
        status: 400,
        json: { error: "period-unverified" },
      });
    }
    expect(submission.observedAt).toBe(currentObservation);
    ownerEvidence = {
      ...submission,
      source: "owner",
      expiresAt: "2026-12-01T02:00:00.000Z",
    };
    return route.fulfill({ json: { saved: true } });
  });
  await openInfrastructure(page, "2026-11-30T23:59:00.000Z");
  await connect(page);
  const meter = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });
  await expect(
    meter.getByText("Use period-to-date coverage from Dec 1, 2026", {
      exact: false,
    }),
  ).toBeVisible();
  await meter.getByLabel("Used requests").fill("48000");
  await meter.getByLabel("Evidence source").selectOption("oci-console");
  await meter.getByLabel("Observation time (UTC)").fill(priorObservation);
  await meter
    .getByLabel("Accounting cutoff (UTC)")
    .fill("2026-11-30T23:56:00.000Z");
  await meter.getByLabel("I verified complete coverage").check();
  const submit = meter.getByRole("button", { name: "Save reading" });
  await submit.click();
  await expect(meter.getByRole("alert")).toContainText(
    "current UTC billing month",
  );
  await meter.getByLabel("Observation time (UTC)").fill(currentObservation);
  await meter
    .getByLabel("Accounting cutoff (UTC)")
    .fill("2026-12-01T00:01:00.000Z");
  await submit.click();
  await expect(
    meter.getByText("2,000 requests", { exact: true }),
  ).toBeVisible();
  expect(submittedPeriods).toEqual([
    ["2026-11-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"],
    ["2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"],
  ]);
});
