import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { first, item, second } from "./history-fixture";
import { inventoryPage, verified } from "./inventory-fixture";
import { reportedOutboundSnapshot } from "./oci-allowance-fixture";

test("the read-only browser artifact opens retained reads without Retry provisioning", async ({
  page,
}) => {
  const clean = {
    ...item(second),
    outcome: "failed",
    unresolved: { requests: 0, mutations: 0 },
  };
  const reads: string[] = [];
  const token = "h".repeat(40);
  await page.clock.setFixedTime(new Date("2026-11-28T14:12:02.000Z"));
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    expect(route.request().method()).toBe("GET");
    expect(url.origin).toBe(new URL(page.url()).origin);
    expect(route.request().headers().authorization).toBe(`Bearer ${token}`);
    reads.push(url.pathname);
    if (url.pathname === "/api/inventory") {
      await route.fulfill({ json: inventoryPage([verified]) });
    } else if (url.pathname === "/api/inventory/oci-storage") {
      await route.fulfill({
        json: {
          ...reportedOutboundSnapshot,
          attemptedAt: "2026-11-28T14:12:00.000Z",
          provenance: {
            lastSettledAttemptAt: reportedOutboundSnapshot.attemptedAt,
            pending: {
              startedAt: "2026-11-28T14:12:00.000Z",
              overdueAt: "2026-11-28T14:12:10.000Z",
            },
          },
        },
      });
    } else if (url.pathname === "/api/history") {
      await route.fulfill({
        json: { items: [item(first), clean], next: null },
      });
    } else if (url.pathname === `/api/history/${first}`) {
      await route.fulfill({ json: item(first) });
    } else if (url.pathname === `/api/history/${second}`) {
      await route.fulfill({ json: clean });
    } else {
      await route.fulfill({ status: 404 });
    }
  });

  await page.goto("/");
  await expect(page.getByRole("banner")).toContainText("Read only");
  await expect(page.getByRole("contentinfo")).toHaveText(
    "No lifecycle controls. No provider requests. Historical evidence remains unchanged.",
  );
  await expect(
    page.getByRole("heading", { name: "Infrastructure" }),
  ).toBeVisible();
  const outbound = page.getByRole("region", { name: "OCI outbound transfer" });
  await expect(outbound).toHaveCount(0);
  expect(reads).toEqual([]);
  await page.getByLabel("Owner access token").fill(token);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(
    page.getByRole("heading", { name: "Alpha bucket" }),
  ).toBeVisible();

  await expect(
    page
      .getByRole("region", { name: "Usage and free-plan headroom" })
      .getByLabel("Refresh usage from summary"),
  ).toBeVisible();

  await expect(
    page.getByRole("region", { name: "OCI Object Storage allowance" }),
  ).toContainText("Unknown");

  await expect(outbound).toHaveAccessibleDescription("Collection pending.");
  await expect(outbound).toContainText("Previous observation");
  await expect(outbound).toContainText("10,000 GB");
  await expect(
    outbound.locator("dt", { hasText: "Remaining allowance" }).locator("+ dd"),
  ).toHaveText("Unknown");
  await expect(outbound).toContainText(
    "Last settled result OCI reports usage without a verified accounting cutoff.",
  );
  await expect(
    outbound.locator(
      `time[datetime="${reportedOutboundSnapshot.attemptedAt}"]`,
    ),
  ).toBeVisible();
  await expect(outbound).not.toContainText("threshold reached");

  await expect(page.getByRole("button", { name: "Review plan" })).toHaveCount(
    0,
  );

  const response = await page.goto(`/operations/${first}`);
  expect(response?.status()).toBe(200);
  expect(response?.headers()["content-security-policy"]).toContain(
    "style-src 'self' 'sha256-",
  );
  await expect(
    page.getByRole("heading", { name: "Operation history" }),
  ).toBeVisible();
  await expect(page.getByLabel("History access token")).toBeVisible();
  await expect(page.getByRole("region", { name: "History access" })).toHaveCSS(
    "border-top-width",
    "1px",
  );
  expect(reads.toSorted()).toEqual([
    "/api/inventory",
    "/api/inventory/oci-storage",
  ]);
  await page.getByLabel("History access token").fill(token);
  await page.getByRole("button", { name: "Load history" }).click();
  await expect(
    page.getByRole("link", { name: new RegExp(first) }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Recorded lifecycle state" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Retry provisioning" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Check provider" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Approve proposal" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Attention reasons" }).getByRole("link", {
      name: "Owner recovery evidence checks",
    }),
  ).toBeVisible();

  await page.getByRole("link", { name: new RegExp(second) }).click();
  await expect(
    page.getByRole("region", { name: "Selected operation" }),
  ).toContainText(second);
  await expect(page.getByRole("region", { name: "Retry access" })).toHaveCount(
    0,
  );
  expect(reads.toSorted()).toEqual([
    "/api/history",
    `/api/history/${first}`,
    `/api/history/${second}`,
    "/api/inventory",
    "/api/inventory/oci-storage",
  ]);
});

test("the staged Pages root publishes only History and Inventory Functions", async () => {
  const root = resolve(import.meta.dirname, "../dist/read-only");
  const files = await Promise.all(
    ["functions", "edge", "contracts"].map(async (directory) => {
      const entries = await readdir(join(root, directory), {
        recursive: true,
        withFileTypes: true,
      });
      return entries
        .filter((entry) => !entry.isDirectory())
        .map((entry) => relative(root, join(entry.parentPath, entry.name)));
    }),
  );
  expect(files.flat().sort()).toEqual([
    "contracts/history-fields.ts",
    "contracts/inventory.ts",
    "contracts/oci-storage.ts",
    "edge/history-proxy.ts",
    "edge/inventory-proxy.ts",
    "edge/oci-storage-proxy.ts",
    "edge/read-proxy.ts",
    "functions/api/history/[[rest]].ts",
    "functions/api/history/[operation].ts",
    "functions/api/history/index.ts",
    "functions/api/inventory/[[rest]].ts",
    "functions/api/inventory/index.ts",
    "functions/api/inventory/oci-storage.ts",
  ]);
  expect(
    JSON.parse(await readFile(join(root, "browser/_routes.json"), "utf8")),
  ).toEqual({
    version: 1,
    include: [
      "/api/history",
      "/api/history/*",
      "/api/inventory",
      "/api/inventory/*",
    ],
    exclude: [],
  });

  for (const file of ["history-fields.ts", "inventory.ts", "oci-storage.ts"]) {
    expect(await readFile(join(root, "contracts", file), "utf8")).toBe(
      await readFile(
        resolve(import.meta.dirname, "../../contracts", file),
        "utf8",
      ),
    );
  }

  const assets = await readdir(join(root, "browser"), { recursive: true });
  const scripts = assets.filter((asset) => asset.endsWith(".js"));
  expect(scripts.length).toBeGreaterThan(0);
  for (const script of scripts) {
    const bundle = await readFile(join(root, "browser", script), "utf8");
    expect(/Retry provisioning|Retry access|\/api\/retry/.test(bundle)).toBe(
      false,
    );
    expect(bundle).not.toContain("/api/inventory/bucket-review");
    expect(bundle).not.toContain("/api/inventory/bucket-name-refresh");
    expect(bundle).not.toContain("Refresh name evidence");
    expect(bundle).not.toContain("Run diagnostic name refresh");
    expect(bundle).not.toContain("/api/inventory/bucket-approval");
    expect(bundle).not.toContain("/api/history/cancel-provisioning");
    expect(bundle).not.toContain("Cancel provisioning");
    expect(bundle).not.toContain("/api/inventory/verify-bucket");
    expect(bundle).not.toContain("Verify bucket");
    expect(bundle).not.toContain("/api/inventory/teardown-review");
    expect(bundle).not.toContain("/api/inventory/teardown-approval");
    expect(bundle).not.toContain("Approve bucket teardown");
  }
});

test("the staged browser shows a waiting operation without a cancellation control", async ({
  page,
}) => {
  const waiting = {
    ...item(first),
    kind: "bucket-provisioning",
    provisioning: { state: "waiting", changedAt: "2026-11-28T14:12:00.000Z" },
    outcome: "active",
    phase: null,
    expiresAt: "2026-11-28T14:25:00.000Z",
    budgets: {
      normal: { used: 0, limit: 160 },
      cleanup: { used: 0, limit: 40 },
    },
    unresolved: { requests: 0, mutations: 0 },
  };
  await page.clock.setFixedTime(new Date("2026-11-28T14:12:02.000Z"));
  await page.route("**/api/history", (route) =>
    route.fulfill({
      json: { items: [waiting], next: null },
    }),
  );
  await page.route(`**/api/history/${first}`, (route) =>
    route.fulfill({ json: waiting }),
  );
  await page.goto(`/operations/${first}`);
  await page.getByLabel("History access token").fill("h".repeat(40));
  await page.getByRole("button", { name: "Load history" }).click();
  const selected = page.getByRole("region", { name: "Selected operation" });
  await expect(selected).toContainText("Waiting for verified OCI headroom");
  await expect(
    selected.getByRole("button", { name: "Cancel provisioning" }),
  ).toHaveCount(0);
});

test("the staged browser hides owner submission even if the saved read advertises action access", async ({
  page,
}) => {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") {
      writes.push(request.url());
    }
  });
  await page.clock.setFixedTime(new Date("2026-11-28T14:12:02.000Z"));
  await page.route(/\/api\/inventory\?/, (route) =>
    route.fulfill({ json: inventoryPage([verified]) }),
  );
  await page.route("**/api/inventory/oci-storage", (route) =>
    route.fulfill({
      json: {
        attemptedAt: null,
        gap: null,
        reading: null,
        ownerEvidenceTarget: "ocid1.tenancy.oc1..fixture",
        ownerEvidenceServerTime: "2026-11-28T14:12:02.000Z",
        ownerEvidence: {
          requests: {
            meter: "requests",
            unit: "requests",
            periodStart: "2026-11-01T00:00:00.000Z",
            periodEnd: "2026-12-01T00:00:00.000Z",
            amount: "47000",
            zeroVerified: false,
            source: "owner",
            coverage: "complete",
            evidenceSource: "oci-usage-report",
            accountingCutoff: "2026-11-28T14:00:00.000Z",
            observedAt: "2026-11-28T14:12:00.000Z",
            expiresAt: "2026-11-29T14:12:00.000Z",
          },
        },
      },
    }),
  );
  await page.goto("/");
  await page.getByLabel("Owner access token").fill("h".repeat(40));
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(
    page.getByRole("region", { name: "OCI Object Storage allowance" }),
  ).toContainText("Unknown");
  const requests = page.getByRole("region", {
    name: "OCI Object Storage API requests",
  });
  await expect(requests).toContainText("Owner evidence · OCI usage report");
  await expect(requests).toContainText("3,000 requests");
  await expect(page.getByRole("button", { name: "Save reading" })).toHaveCount(
    0,
  );
  expect(writes).toEqual([]);
  const root = resolve(import.meta.dirname, "../dist/read-only/browser");
  for (const file of await readdir(root)) {
    if (file.endsWith(".js")) {
      expect(await readFile(join(root, file), "utf8")).not.toContain(
        "/api/oci-allowance-evidence",
      );
    }
  }
});
