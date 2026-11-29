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
  const ownerSource = join(trial, "state-probe.ts");
  const nonOwnerSource = join(trial, "non-owner.ts");
  const adapterSource = `import * as FetchHttpClient from "effect/http/FetchHttpClient";
export const fetchLayer = FetchHttpClient.layer;
`;
  const effectImport = 'import * as Effect from "effect/Effect";\n';
  // Run the repository gate in the isolated project with a 30-second timeout.
  // Reuse the caller's installed dependency graph without installing in the fixture.
  const runEffectDiagnostics = () =>
    spawnSync("pnpm", ["run", "check:effect"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, pnpm_config_verify_deps_before_run: "false" },
      timeout: 30000,
    });

  writeFileSync(
    ownerSource,
    `${effectImport}${adapterSource}export const result = Effect.succeed(1);\n`,
  );
  const passing = runEffectDiagnostics();
  assert.ifError(passing.error);
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);

  writeFileSync(nonOwnerSource, adapterSource);
  const misplaced = runEffectDiagnostics();
  assert.ifError(misplaced.error);
  const misplacedDiagnostics = misplaced.stdout + misplaced.stderr;
  assert.equal(misplaced.status, 1, misplacedDiagnostics);
  assert.match(
    misplacedDiagnostics,
    /src[/\\]trial[/\\]non-owner\.ts.*effect\(unstableApiUsage\).*FetchHttpClient#layer/,
  );

  rmSync(nonOwnerSource);
  writeFileSync(
    ownerSource,
    `${effectImport}${adapterSource}Effect.succeed(1);\n`,
  );
  const floating = runEffectDiagnostics();
  assert.ifError(floating.error);
  const diagnostics = floating.stdout + floating.stderr;
  assert.equal(floating.status, 1, diagnostics);
  assert.match(
    diagnostics,
    /src[/\\]trial[/\\]state-probe\.ts.*effect\(floatingEffect\)/,
  );

  const cacheSource = `import type { Effect } from "effect";
import { Context } from "effect";
class Storage extends Context.Service<Storage, {
  read: Effect.Effect<string>;
}>()("Storage") {}
export class Cache extends Context.Service<Cache, {
  read: Effect.Effect<string, never, Storage>;
  write: (value: string) => Effect.Effect<void, never, Storage>;
}>()("Cache") {}
`;
  writeFileSync(ownerSource, cacheSource.replaceAll(", Storage", ""));
  const internal = runEffectDiagnostics();
  assert.ifError(internal.error);
  assert.equal(internal.status, 0, internal.stdout + internal.stderr);

  writeFileSync(ownerSource, cacheSource);
  const leaking = runEffectDiagnostics();
  assert.ifError(leaking.error);
  const leakingDiagnostics = leaking.stdout + leaking.stderr;
  assert.equal(leaking.status, 1, leakingDiagnostics);
  assert.match(
    leakingDiagnostics,
    /src[/\\]trial[/\\]state-probe\.ts.*error effect\(leakingRequirements\).*Storage/,
  );
});
