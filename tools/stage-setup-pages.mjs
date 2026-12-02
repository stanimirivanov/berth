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
const output = resolve(repo, "ui/dist/owner-setup");

/** Stage the Setup artifact with its own API and static routes. */
function stage() {
  rmSync(output, { recursive: true, force: true });
  const browser = resolve(output, "ui/browser");
  cpSync(resolve(repo, "ui/dist/owner-setup-build/browser"), browser, {
    recursive: true,
  });
  for (const file of [
    "sql/setup-draft.sql",
    "src/http/bounded-json.ts",
    "ui/contracts/setup.ts",
    "ui/edge/setup-access.ts",
    "ui/functions/api/setup.ts",
    "ui/functions/setup.ts",
  ]) {
    const destination = resolve(output, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(resolve(repo, file), destination);
  }
  copyFileSync(resolve(browser, "index.html"), resolve(browser, "setup.html"));
  writeFileSync(resolve(browser, "_redirects"), "/ /setup 302\n");
  const routes = { version: 1, include: ["/setup", "/api/setup"], exclude: [] };
  writeFileSync(
    resolve(browser, "_routes.json"),
    `${JSON.stringify(routes, null, 2)}\n`,
  );
}

stage();
