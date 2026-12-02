import { defineConfig } from "@playwright/test";

/** Run the staged Setup browser scenarios in Chromium. */
export default defineConfig({
  testDir: "./tests/local",
  testMatch: "setup.spec.ts",
  workers: 1,
  use: { browserName: "chromium" },
});
