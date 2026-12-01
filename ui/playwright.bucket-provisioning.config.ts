import { defineConfig } from "@playwright/test";
import { preview } from "./playwright.config";

const managedPreview = {
  ...preview,
  command:
    "cd .. && pnpm run build:ui:managed && node dist/scripts/history-server.js",
  url: "http://127.0.0.1:4202",
  env: { BERTH_UI_MANAGED: "1" },
};

export default defineConfig({
  testDir: "./tests/local",
  fullyParallel: false,
  workers: 1,
  use: { browserName: "chromium" },
  projects: [
    {
      name: "provisioning",
      testMatch: "bucket-provisioning.spec.ts",
      use: { baseURL: preview.url },
    },
    {
      name: "managed",
      testMatch: "managed-hosting.spec.ts",
      use: { baseURL: managedPreview.url },
    },
  ],
  webServer: [preview, managedPreview],
});
