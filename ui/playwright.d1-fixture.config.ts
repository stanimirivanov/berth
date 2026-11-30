import { defineConfig } from "@playwright/test";
import { preview } from "./playwright.config";

export default defineConfig({
  testDir: "./tests/local",
  testMatch: "d1-hosting.spec.ts",
  workers: 1,
  use: { baseURL: preview.url, browserName: "chromium" },
  webServer: { ...preview, env: { BERTH_UI_D1_FIXTURE: "1" } },
});
