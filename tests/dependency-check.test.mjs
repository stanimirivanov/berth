import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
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

test("Knip rejects unlisted packages and runtime cycles in both package graphs", async (t) => {
  const repository = fileURLToPath(new URL("..", import.meta.url));
  const fixture = mkdtempSync(join(tmpdir(), "berth-dependency-check-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const pkg = JSON.parse(
    readFileSync(join(repository, "package.json"), "utf8"),
  );
  copyFileSync(join(repository, "knip.js"), join(fixture, "knip.js"));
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
      devDependencies: {
        fflate: pkg.devDependencies.fflate,
        knip: pkg.devDependencies.knip,
      },
    }),
  );
  mkdirSync(join(fixture, "ui"));
  copyFileSync(
    join(repository, "ui", "knip.json"),
    join(fixture, "ui", "knip.json"),
  );
  const uiManifestFile = join(fixture, "ui", "package.json");
  const uiManifest = { name: "ui-fixture", type: "module" };
  writeFileSync(uiManifestFile, JSON.stringify(uiManifest));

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
  appendFileSync(
    join(fixture, "src", "trial", "index.ts"),
    'import "fflate";\n',
  );

  const runCheck = () =>
    spawnSync("pnpm", ["run", "check:dependencies"], {
      cwd: fixture,
      encoding: "utf8",
      // The fixture reuses the caller's frozen installation.
      env: {
        ...process.env,
        NO_COLOR: "1",
        pnpm_config_verify_deps_before_run: "false",
      },
      timeout: 30000,
    });
  const passing = runCheck();
  assert.ifError(passing.error);
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);

  for (const entry of entries) {
    const valueFile = join(fixture, entry, "value.ts");
    const acyclic = readFileSync(valueFile, "utf8");
    await t.test(`rejects an unlisted package in ${entry}`, (control) => {
      control.after(() => writeFileSync(valueFile, acyclic));
      writeFileSync(valueFile, `import "berth-missing-package";\n${acyclic}`);
      const failing = runCheck();
      assert.ifError(failing.error);
      assert.match(failing.stdout, /Unlisted dependencies/);
      assert.match(failing.stdout, /berth-missing-package/);
      assert.equal(failing.status, 1, failing.stdout + failing.stderr);
    });
    await t.test(`rejects a cycle on its own in ${entry}`, (control) => {
      control.after(() => writeFileSync(valueFile, acyclic));
      writeFileSync(
        valueFile,
        'import { result } from "./index.ts";\nexport const value: number = result;\n',
      );
      const failing = runCheck();
      assert.ifError(failing.error);
      assert.match(failing.stdout, /Circular dependencies/);
      assert.doesNotMatch(failing.stdout, /Unlisted dependencies/);
      assert.equal(failing.status, 1, failing.stdout + failing.stderr);
    });
  }

  await t.test("requires UI imports in the UI manifest", () => {
    const uiValueFile = join(fixture, "ui", "functions", "value.ts");
    appendFileSync(uiValueFile, 'import "fflate";\n');
    const wrongManifest = runCheck();
    assert.ifError(wrongManifest.error);
    assert.equal(
      wrongManifest.status,
      1,
      wrongManifest.stdout + wrongManifest.stderr,
    );
    assert.match(wrongManifest.stdout, /Unlisted dependencies \(1\)/);
    assert.match(wrongManifest.stdout, /fflate +functions\/value\.ts:/);

    writeFileSync(
      uiManifestFile,
      JSON.stringify({
        ...uiManifest,
        devDependencies: { fflate: pkg.devDependencies.fflate },
      }),
    );
    const correctManifest = runCheck();
    assert.ifError(correctManifest.error);
    assert.equal(
      correctManifest.status,
      0,
      correctManifest.stdout + correctManifest.stderr,
    );
  });
});
