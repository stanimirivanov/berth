import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("the pre-push audit checks both lockfiles from the pushed commit", (t) => {
  const repository = fileURLToPath(new URL("..", import.meta.url));
  const fixture = mkdtempSync(join(tmpdir(), "berth-audit-sensor-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  for (const dir of [".githooks", "bin", "tools", "ui"]) {
    mkdirSync(join(fixture, dir));
  }
  for (const file of [".githooks/pre-push", "tools/check-audit.sh"]) {
    copyFileSync(join(repository, file), join(fixture, file));
  }
  chmodSync(join(fixture, ".githooks/pre-push"), 0o755);
  for (const dir of [".", "ui"]) {
    writeFileSync(join(fixture, dir, "package.json"), "{}\n");
    writeFileSync(join(fixture, dir, "pnpm-workspace.yaml"), "{}\n");
  }
  // Use lockfile contents as the audit result and require the CI threshold.
  writeFileSync(
    join(fixture, "bin", "pnpm"),
    `#!/bin/sh
set -eu
scope=root
if [ "${"$"}{1:-}" = --dir ]; then
  scope=$2
  cd "$2"
  shift 2
fi
[ "$*" = 'audit --audit-level high' ]
printf '%s %s\\n' "$scope" "$(cat pnpm-lock.yaml)"
[ "$(cat pnpm-lock.yaml)" = clean ]
`,
    { mode: 0o755 },
  );
  const remote = join(fixture, "remote.git");
  /** @param {...string} args Arguments passed to Git in the fixture. */
  const git = (...args) => {
    const result = spawnSync("git", args, {
      cwd: fixture,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: join(fixture, "bin") + delimiter + process.env.PATH,
      },
      timeout: 5000,
    });
    assert.ifError(result.error);
    return result;
  };
  /** @param {...string} args Arguments for a Git command expected to succeed. */
  const gitOk = (...args) => {
    const result = git(...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.trim();
  };

  gitOk("init", "--quiet");
  gitOk("init", "--quiet", "--bare", remote);
  gitOk("config", "core.hooksPath", ".githooks");
  const outcomes = /** @type {const} */ ([
    ["high", "clean"],
    ["clean", "high"],
    ["clean", "clean"],
  ]);
  for (const [root, ui] of outcomes) {
    writeFileSync(join(fixture, "pnpm-lock.yaml"), root);
    writeFileSync(join(fixture, "ui", "pnpm-lock.yaml"), ui);
    gitOk("add", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "ui");
    gitOk(
      "-c",
      "user.name=Berth fixture",
      "-c",
      "user.email=berth@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "Set audit fixture results",
    );

    // Both unstaged results disagree with the committed lockfiles.
    writeFileSync(
      join(fixture, "pnpm-lock.yaml"),
      root === "clean" ? "high" : "clean",
    );
    writeFileSync(
      join(fixture, "ui", "pnpm-lock.yaml"),
      ui === "clean" ? "high" : "clean",
    );
    const push = git("push", remote, "HEAD:refs/heads/audit-fixture");
    const output = push.stdout + push.stderr;
    assert.ok(output.includes(`root ${root}`), output);
    assert.ok(output.includes(`ui ${ui}`), output);
    if (root === "high" || ui === "high") {
      assert.equal(push.status, 1, output);
      assert.match(output, /Dependency audit failed/);
      assert.equal(
        git(
          "--git-dir",
          remote,
          "show-ref",
          "--verify",
          "--quiet",
          "refs/heads/audit-fixture",
        ).status,
        1,
      );
    } else {
      assert.equal(push.status, 0, output);
      assert.equal(
        gitOk("--git-dir", remote, "rev-parse", "refs/heads/audit-fixture"),
        gitOk("rev-parse", "HEAD"),
      );
    }
  }
  assert.doesNotMatch(
    gitOk("push", remote, ":refs/heads/audit-fixture"),
    /Auditing/,
  );
});
