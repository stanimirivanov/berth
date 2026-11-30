import {
  copyFileSync,
  cpSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(repo, "ui/dist/d1-fixture");

/** Preserve import paths while copying only explicitly reviewed edge source. */
function stage() {
  rmSync(output, { recursive: true, force: true });
  const browser = resolve(output, "ui/browser");
  cpSync(resolve(repo, "ui/dist/d1-fixture-build/browser"), browser, {
    recursive: true,
  });
  for (const file of [
    "src/http/bounded-json.ts",
    "contracts/history-fields.ts",
    "contracts/inventory.ts",
    "contracts/oci-storage.ts",
    "ui/contracts/history-fields.ts",
    "ui/contracts/inventory.ts",
    "ui/contracts/oci-storage.ts",
    "ui/contracts/d1-fixture.ts",
    "ui/edge/read-proxy.ts",
    "ui/edge/history-proxy.ts",
    "ui/edge/inventory-proxy.ts",
    "ui/edge/oci-storage-proxy.ts",
    "ui/functions/api/history/index.ts",
    "ui/functions/api/history/[operation].ts",
    "ui/functions/api/history/[[rest]].ts",
    "ui/functions/api/inventory/index.ts",
    "ui/functions/api/inventory/[[rest]].ts",
    "ui/functions/api/inventory/oci-storage.ts",
  ]) {
    const destination = resolve(output, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(resolve(repo, file), destination);
  }
  copyFileSync(
    resolve(repo, "ui/tests/fixture-pages/d1-fixture.ts"),
    resolve(output, "ui/functions/api/d1-fixture.ts"),
  );
  const routes = {
    version: 1,
    include: [
      "/api/history",
      "/api/history/*",
      "/api/inventory",
      "/api/inventory/*",
      "/api/d1-fixture",
    ],
    exclude: [],
  };
  writeFileSync(
    resolve(browser, "_routes.json"),
    `${JSON.stringify(routes, null, 2)}\n`,
  );
}

stage();
