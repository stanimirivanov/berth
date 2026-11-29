import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("Effect diagnostics inspect included source files and reject a floating Effect", (t) => {
  const repository = fileURLToPath(new URL("..", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "berth-effect-diagnostics-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "tsconfig.effect.json",
  ]) {
    copyFileSync(join(repository, file), join(directory, file));
  }
  symlinkSync(
    join(repository, "node_modules"),
    join(directory, "node_modules"),
    "junction",
  );
  const trial = join(directory, "src", "trial");
  mkdirSync(trial, { recursive: true });
  const source = join(trial, "state-probe.ts");
  const imports = 'import * as Effect from "effect/Effect";\n';
  const check = () =>
    spawnSync("pnpm", ["run", "check:effect"], {
      cwd: directory,
      encoding: "utf8",
      timeout: 30000,
    });

  writeFileSync(source, `${imports}export const result = Effect.succeed(1);\n`);
  const passing = check();
  assert.ifError(passing.error);
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);

  writeFileSync(source, `${imports}Effect.succeed(1);\n`);
  const failing = check();
  assert.ifError(failing.error);
  const diagnostics = failing.stdout + failing.stderr;
  assert.equal(failing.status, 1, diagnostics);
  assert.match(diagnostics, /src[/\\]trial[/\\]state-probe\.ts/);
  assert.match(diagnostics, /floatingEffect/);
});
