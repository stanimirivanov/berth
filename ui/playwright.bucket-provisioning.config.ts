import { defineConfig } from "@playwright/test";
import { preview } from "./playwright.config";

export default defineConfig({
  testDir: "./tests/local",
  testIgnore: "d1-hosting.spec.ts",
  fullyParallel: false,
  workers: 1,
  use: { baseURL: "http://127.0.0.1:4201", browserName: "chromium" },
  webServer: preview,
});
