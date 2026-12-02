import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/local",
  testMatch: "setup.spec.ts",
  workers: 1,
  use: { browserName: "chromium" },
});
