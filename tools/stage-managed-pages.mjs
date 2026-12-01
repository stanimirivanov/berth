import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(repo, "ui/dist/managed");
const files = [
  "ui/functions/api/[[managed]].ts",
  "ui/edge/managed-proxy.ts",
  "ui/edge/history-proxy.ts",
  "ui/edge/inventory-proxy.ts",
  "ui/edge/oci-storage-proxy.ts",
  "ui/edge/owner-evidence-proxy.ts",
  "ui/edge/read-proxy.ts",
  "ui/edge/retry-proxy.ts",
  "src/http/bounded-json.ts",
  "src/http/empty-control.ts",
];
const contracts = [
  "bucket-name-refresh.ts",
  "bucket-review-path.ts",
  "bucket-review.ts",
  "bucket-teardown.ts",
  "history-fields.ts",
  "inventory.ts",
  "oci-storage.ts",
];
for (const contract of contracts) {
  files.push(`contracts/${contract}`, `ui/contracts/${contract}`);
}

/** Copy only the managed runtime's known dependencies, preserving their import layout.
 * @param {string} relativePath The file's path from the repository root.
 */
function stage(relativePath) {
  const target = resolve(output, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(resolve(repo, relativePath), target);
}

// Replace only the generated managed tree so stale Function source cannot be staged.
rmSync(output, { recursive: true, force: true });
cpSync(
  resolve(repo, "ui/dist/managed-build/browser"),
  resolve(output, "ui/browser"),
  { recursive: true },
);
for (const file of files) stage(file);
