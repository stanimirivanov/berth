import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("Knip rejects unlisted packages and runtime cycles in both package graphs", (t) => {
  const repository = fileURLToPath(new URL("..", import.meta.url));
  const fixture = mkdtempSync(join(tmpdir(), "berth-dependency-check-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const pkg = JSON.parse(
    readFileSync(join(repository, "package.json"), "utf8"),
  );
  copyFileSync(join(repository, "knip.jsonc"), join(fixture, "knip.jsonc"));
  symlinkSync(
    join(repository, "node_modules"),
    join(fixture, "node_modules"),
    "junction",
  );
  writeFileSync(
    join(fixture, "package.json"),
    JSON.stringify({
      name: "backend-fixture",
      type: "module",
      scripts: { "check:dependencies": pkg.scripts["check:dependencies"] },
      devDependencies: { knip: pkg.devDependencies.knip },
    }),
  );
  mkdirSync(join(fixture, "ui"));
  writeFileSync(
    join(fixture, "ui", "package.json"),
    JSON.stringify({ name: "ui-fixture", type: "module" }),
  );

  const entries = ["src/trial", "ui/functions"];
  for (const entry of entries) {
    const directory = join(fixture, entry);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "index.ts"),
      'import { value } from "./value.ts";\nexport const result = value;\n',
    );
    writeFileSync(join(directory, "value.ts"), "export const value = 42;\n");
  }
  const runCheck = () =>
    spawnSync("pnpm", ["run", "check:dependencies", "--reporter", "json"], {
      cwd: fixture,
      encoding: "utf8",
      // The fixture reuses the caller's frozen installation.
      env: { ...process.env, pnpm_config_verify_deps_before_run: "false" },
      timeout: 30000,
    });
  const passing = runCheck();
  assert.ifError(passing.error);
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);
  assert.deepEqual(JSON.parse(passing.stdout).issues, []);

  for (const entry of entries)
    writeFileSync(
      join(fixture, entry, "value.ts"),
      'import { result } from "./index.ts";\nimport "berth-missing-package";\nexport const value: number = result;\n',
    );
  const failing = runCheck();
  assert.ifError(failing.error);
  assert.equal(failing.status, 1, failing.stdout + failing.stderr);
  const issues = JSON.parse(failing.stdout).issues;
  for (const entry of entries) {
    const issue = issues.find(
      (/** @type {{ file: string }} */ item) =>
        item.file === `${entry}/value.ts`,
    );
    assert.equal(issue?.unlisted[0]?.name, "berth-missing-package");
    assert.equal(issue?.cycles.length, 1);
  }
});
