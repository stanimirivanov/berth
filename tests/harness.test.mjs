import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyze, privatePath } from "../tools/harness.mjs";

test("the source inventory checks unstaged moves and rejects symlinks", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "berth-source-inventory-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  execFileSync("git", ["init", "--quiet"], { cwd });
  const old = "ui/src/setup/old-panel.ts";
  const moved = "ui/src/setup/components/old-panel.ts";
  mkdirSync(join(cwd, "ui/src/setup/components"), { recursive: true });
  writeFileSync(join(cwd, old), "export const value = true;\n");
  execFileSync("git", ["add", "--", old], { cwd });
  renameSync(join(cwd, old), join(cwd, moved));

  const harness = fileURLToPath(
    new URL("../tools/harness.mjs", import.meta.url),
  );
  const check = () =>
    spawnSync(process.execPath, [harness], { cwd, encoding: "utf8" });

  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  writeFileSync(join(cwd, moved), 'import "../../../edge/proxy";\n');
  const invalid = check();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /old-panel\.ts:1 \[architecture\]/);
  writeFileSync(join(cwd, moved), "export const value = true;\n");
  symlinkSync(join(cwd, moved), join(cwd, old));
  const symlink = check();
  assert.equal(symlink.status, 1);
  assert.match(symlink.stderr, /^harness-input:/);
});

test("documentation gate requires prose on contracts and nontrivial helpers", () => {
  for (const text of [
    "export function x() {}",
    "export type X = string;",
    "interface X {}",
    "export const x = 1;",
    "class X {}",
    "/** @returns value */\nexport function x() {}",
    "function x(){\nlet a=0;\na++;\na++;\na++;\nreturn a;\n}",
  ]) {
    assert.ok(
      analyze({ "src/trial/runtime-probe.ts": text }).some(
        (x) => x.rule === "documentation",
      ),
      text,
    );
  }
  assert.deepEqual(
    analyze({
      "src/trial/runtime-probe.ts":
        "/** Authenticated entry; never performs provider work without admission. */\nexport function x() {}",
    }),
    [],
  );
});

test("architecture checks all module syntax and rejects runtime administrator access", () => {
  for (const text of [
    'import "../../scripts/oci-admin.js";',
    'export * from "../../scripts/oci-admin.js";',
    'type X = import("../../scripts/oci-admin.js").X;',
    'void import("../../scripts/oci-admin.js");',
    "void import(name);",
    'const fs = require("node:fs");',
    'import "node:fs";',
  ])
    assert.ok(
      analyze({ "src/trial/runtime-probe.ts": text }).some(
        (x) => x.rule === "architecture",
      ),
      text,
    );
  assert.ok(
    analyze({ "src/trial/unknown.ts": "" }).some(
      (x) => x.rule === "architecture",
    ),
  );
});

test("D1 management implements only its application port and bounded HTTP boundary", () => {
  const adapter = "src/providers/cloudflare/d1-management.ts";
  const port = "src/application/d1/contract.ts";
  const composition = [
    'import { request } from "node:https";',
    'import { Readable } from "node:stream";',
    'import type { D1Management } from "../../application/d1/contract.ts";',
    'import { boundedJson } from "../../http/bounded-json.ts";',
  ].join("\n");
  const files = {
    [adapter]: composition,
    [port]: "",
    "src/http/bounded-json.ts": "",
    "src/providers/oci/client.ts": "",
    "src/trial/live-index.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const [file, specifier] of /** @type {const} */ ([
    [adapter, "@alchemy.run/cloudflare"],
    [adapter, "node:fs"],
    [adapter, "../oci/client.ts"],
    [port, "../../providers/cloudflare/d1-management.ts"],
    ["src/trial/live-index.ts", "../providers/cloudflare/d1-management.ts"],
  ])) {
    const findings = analyze({
      ...files,
      [file]: `${files[file]}\nimport ${JSON.stringify(specifier)};`,
    });
    assert.ok(
      findings.some(
        (finding) => finding.file === file && finding.rule === "architecture",
      ),
    );
  }
});

test("D1 lifecycle and storage protect the application and retained trial boundaries", () => {
  const contract = "src/application/d1/contract.ts";
  const validation = "src/application/d1/validation.ts";
  const lifecycle = "src/application/d1/lifecycle.ts";
  const storage = "src/storage/postgres/d1-lifecycle.ts";
  const provider = "src/providers/cloudflare/d1-management.ts";
  const trial = "src/trial/live-index.ts";
  const files = {
    [contract]: "",
    [validation]: "",
    [lifecycle]: [
      'import type { D1Management } from "./contract.ts";',
      'import { isD1Uuid } from "./validation.ts";',
    ].join("\n"),
    [storage]: [
      'import type { Pool } from "pg";',
      'import type { D1OwnedReceipt } from "../../application/d1/contract.ts";',
      'import type { D1LifecycleLedger } from "../../application/d1/lifecycle.ts";',
      'import { isD1Uuid } from "../../application/d1/validation.ts";',
    ].join("\n"),
    [provider]:
      'import { isD1Uuid } from "../../application/d1/validation.ts";',
    [trial]: "",
    "src/storage/postgres/bucket-teardown.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const [file, forbidden] of /** @type {const} */ ([
    [lifecycle, 'import "../../storage/postgres/d1-lifecycle.ts";'],
    [lifecycle, 'import "../../providers/cloudflare/d1-management.ts";'],
    [lifecycle, 'import "pg";'],
    [storage, 'import "../../providers/cloudflare/d1-management.ts";'],
    [storage, 'import "./bucket-teardown.ts";'],
    [
      storage,
      'import { d1Lifecycle } from "../../application/d1/lifecycle.ts";',
    ],
    [validation, 'import "./lifecycle.ts";'],
    [trial, 'import "../application/d1/lifecycle.ts";'],
    [trial, 'import "../storage/postgres/d1-lifecycle.ts";'],
  ])) {
    const findings = analyze({
      ...files,
      [file]: `${files[file]}\n${forbidden}`,
    });
    assert.ok(
      findings.some(
        ({ file: source, rule }) => source === file && rule === "architecture",
      ),
      forbidden,
    );
  }
});

test("native D1 schedule composes only injected SQL and the application port", () => {
  const host = "src/managed-d1/host.ts";
  const schedule = "src/application/d1/scheduled.ts";
  const provider = "src/providers/cloudflare/d1-management.ts";
  const fixture = "tests/fixtures/d1-host.ts";
  const files = {
    [host]: [
      'import type { D1Management } from "../application/d1/contract.ts";',
      'import { d1Lifecycle } from "../application/d1/lifecycle.ts";',
      'import { d1Schedule } from "../application/d1/scheduled.ts";',
      'import { postgresD1Ledger } from "../storage/postgres/d1-lifecycle.ts";',
    ].join("\n"),
    [schedule]: [
      'import { createHash } from "node:crypto";',
      'import { boundedJson } from "../../http/bounded-json.ts";',
      'import type { D1ScheduledDelivery } from "./lifecycle.ts";',
      'import { isD1Uuid } from "./validation.ts";',
    ].join("\n"),
    [provider]: "",
    [fixture]: "",
    "src/application/d1/contract.ts": "",
    "src/application/d1/lifecycle.ts": "",
    "src/application/d1/validation.ts": "",
    "src/storage/postgres/d1-lifecycle.ts": "",
    "src/http/bounded-json.ts": "",
    "src/trial/live-index.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const [file, forbidden] of /** @type {const} */ ([
    [host, 'import "../providers/cloudflare/d1-management.ts";'],
    [host, 'import "../../tests/fixtures/d1-host.ts";'],
    [host, 'import "pg";'],
    [schedule, 'import { d1Lifecycle } from "./lifecycle.ts";'],
    [schedule, 'import "../../storage/postgres/d1-lifecycle.ts";'],
    ["src/trial/live-index.ts", 'import "../managed-d1/host.ts";'],
  ])) {
    const findings = analyze({
      ...files,
      [file]: `${files[file]}\n${forbidden}`,
    });
    assert.ok(
      findings.some(
        ({ file: source, rule }) => source === file && rule === "architecture",
      ),
      forbidden,
    );
  }
});

test("managed teardown evidence validation has no administrator or network imports", () => {
  const evidence =
    "src/application/bucket-provisioning/owner-teardown-evidence.ts";
  const valid =
    'import { validTimestamp } from "../../../contracts/history-fields.ts";';
  const files = {
    [evidence]: valid,
    "contracts/history-fields.ts": "",
    "scripts/oci-files.ts": "",
    "src/providers/oci/client.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const invalid of [
    'import "../../../scripts/oci-files.ts";',
    'import "../../providers/oci/client.ts";',
    'import "oci-common";',
  ]) {
    assert.ok(
      analyze({
        ...files,
        [evidence]: `${valid}
${invalid}`,
      }).some(
        (finding) =>
          finding.file === evidence && finding.rule === "architecture",
      ),
    );
  }
});

test("History preview composes its read API and runtime without private-file helpers", () => {
  const preview = "scripts/history-server.ts";
  const composition = [
    'import { readFile } from "node:fs/promises";',
    'import { createServer } from "node:http";',
    'import { resolve } from "node:path";',
    'import { historyApi } from "../src/application/history/api.ts";',
    'import { historyReader } from "../src/application/history/runtime.ts";',
  ].join("\n");
  const files = {
    [preview]: composition,
    "scripts/oci-files.ts": "",
    "src/application/history/api.ts": "",
    "src/application/history/runtime.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  const findings = analyze({
    ...files,
    [preview]: `${composition}\nimport { readPrivateText } from "./oci-files.ts";`,
  });
  assert.ok(
    findings.some(
      (finding) => finding.file === preview && finding.rule === "architecture",
    ),
  );
});

test("History preview requires relative paths for direct local imports", () => {
  const preview = "scripts/history-server.ts";
  const imports = [
    "/fixtures/local-module.mjs",
    "C:\\fixtures\\local-module.mjs",
    "FiLe:///fixtures/local-module.mjs",
  ]
    .map((specifier) => `import ${JSON.stringify(specifier)};`)
    .join("\n");
  const findings = analyze({ [preview]: imports, "scripts/other.ts": imports });
  assert.deepEqual(
    findings.map(({ file, line, rule }) => ({ file, line, rule })),
    [1, 2, 3].map((line) => ({ file: preview, line, rule: "architecture" })),
  );
});

test("loopback bucket review fixtures compose only the reviewed contracts and read adapters", () => {
  const fixtures = "scripts/bucket-review-fixtures.ts";
  const composition = [
    'import { bucketReviewPath } from "../contracts/bucket-review-path.ts";',
    'import { bucketReviewApi } from "../src/application/bucket-review/api.ts";',
    'import type { HistoryDetail } from "../src/application/history/contract.ts";',
  ].join("\n");
  const files = {
    "scripts/history-server.ts": 'import "./bucket-review-fixtures.ts";',
    [fixtures]: composition,
    "contracts/bucket-review-path.ts": "",
    "src/application/bucket-review/api.ts": "",
    "src/application/history/contract.ts": "",
    "scripts/oci-files.ts": "",
    "scripts/private-fixtures.ts": "",
    "neon.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const specifier of [
    "./oci-files.ts",
    "./private-fixtures.ts",
    "../neon.ts",
    "oci-objectstorage",
    "node:fs",
    "/fixtures/local-module.mjs",
    "C:\\fixtures\\local-module.mjs",
    "file:///fixtures/local-module.mjs",
  ]) {
    const findings = analyze({
      ...files,
      [fixtures]: `${composition}\nimport ${JSON.stringify(specifier)};`,
    });
    assert.ok(
      findings.some(
        (finding) =>
          finding.file === fixtures && finding.rule === "architecture",
      ),
      specifier,
    );
  }
});

test("D1 fixture Pages uses reviewed wire dependencies and only the local journey imports it", () => {
  const fixture = "ui/tests/fixture-pages/d1-fixture.ts";
  const imports = [
    'import "../../../src/http/bounded-json.js";',
    'import "../../contracts/d1-fixture.js";',
    'import "../../edge/read-proxy.js";',
  ].join("\n");
  const files = {
    [fixture]: imports,
    "src/http/bounded-json.ts": "",
    "ui/contracts/d1-fixture.ts": "",
    "ui/edge/read-proxy.ts": "",
    "ui/tests/local/d1-hosting.ts": 'import "../fixture-pages/d1-fixture.ts";',
    "src/providers/cloudflare/d1-management.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  /** @type {[file: string, source: string][]} */
  const rejected = [
    [
      fixture,
      `${imports}\nimport("../../../src/providers/cloudflare/d1-management.js");`,
    ],
    [fixture, `${imports}\nimport "node:http";`],
    [fixture, `${imports}\nimport(getPath());`],
    [
      "ui/functions/api/d1-fixture.ts",
      'export { onRequest } from "../../tests/fixture-pages/d1-fixture.js";',
    ],
    [
      "ui/tests/local/bucket-hosting.ts",
      'import "../fixture-pages/d1-fixture";',
    ],
  ];
  for (const [file, source] of rejected) {
    assert.ok(
      analyze({ ...files, [file]: source }).some(
        (finding) => finding.file === file && finding.rule === "architecture",
      ),
      source,
    );
  }
});

test("managed bucket schedules use feature ports without importing trial or provider adapters", () => {
  const file = "src/application/bucket-provisioning/scheduled.ts";
  const files = {
    [file]: [
      'import { matchesBucket } from "./contract.ts";',
      'import type { BucketProvider } from "./contract.ts";',
      'import { boundedJson } from "../../http/bounded-json.ts";',
    ].join("\n"),
    "src/application/bucket-provisioning/contract.ts": "",
    "src/http/bounded-json.ts": "",
    "src/providers/oci/client.ts": "",
    "src/trial/executor.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const specifier of [
    "../../providers/oci/client.ts",
    "../../trial/executor.ts",
    "pg",
  ]) {
    const findings = analyze({
      ...files,
      [file]: `${files[file]}\nimport ${JSON.stringify(specifier)};`,
    });
    assert.ok(
      findings.some(
        (finding) => finding.file === file && finding.rule === "architecture",
      ),
    );
  }
});

test("runtime cycles fail while type-only cycles do not", () => {
  const files = {
    "scripts/a.ts": 'import "./b.js";',
    "scripts/b.ts": 'import "./a.js";',
  };
  assert.ok(analyze(files).some((x) => x.rule === "cycle"));
  assert.ok(
    !analyze({
      "scripts/a.ts": 'import type {B} from "./b.js";',
      "scripts/b.ts": 'import type {A} from "./a.js";',
    }).some((x) => x.rule === "cycle"),
  );
});

test("browser imports stay on the browser side of the server boundary", () => {
  const files = {
    "ui/src/main.ts": 'import "./feature"; import "@angular/core";',
    "ui/src/feature.ts": "",
    "ui/edge/proxy.ts": "",
    "src/trial/deployment.ts": "",
    "ui/functions/api/index.ts": 'export * from "../../edge/proxy.js";',
  };
  assert.deepEqual(analyze(files), []);
  for (const source of [
    'import "../edge/proxy";',
    'import type { Handler } from "../functions/api/index.js";',
    'export * from "../../src/trial/deployment.ts";',
    'void import("../../scripts/history-server.js");',
    'import "../../neon.js";',
  ]) {
    assert.ok(
      analyze({ ...files, "ui/src/main.ts": source }).some(
        (finding) =>
          finding.file === "ui/src/main.ts" && finding.rule === "architecture",
      ),
      source,
    );
  }
});

test("browser and Pages cycles follow each runtime's local imports", () => {
  const browser = {
    "ui/src/feature.ts": 'import "./state";',
    "ui/src/state/index.ts": 'void import("../feature");',
  };
  const pages = {
    "ui/functions/api/index.ts": 'export * from "../../edge/proxy.js";',
    "ui/edge/proxy.ts": 'import "../functions/api/index.js";',
  };
  for (const files of [browser, pages]) {
    const findings = analyze(files);
    assert.deepEqual(
      findings.map((finding) => finding.rule),
      ["cycle"],
    );
  }
  assert.deepEqual(
    analyze({
      ...browser,
      "ui/src/state/index.ts": 'import type { State } from "../feature";',
      ...pages,
      "ui/edge/proxy.ts":
        'export type { Handler } from "../functions/api/index.js";',
    }),
    [],
  );
  assert.deepEqual(
    analyze({
      ...browser,
      "ui/src/state/index.ts": 'import { type State } from "../feature";',
    }),
    [],
  );
  assert.deepEqual(
    analyze({
      ...browser,
      "ui/src/state/index.ts": 'export {} from "../feature";',
    }),
    [],
  );
  assert.ok(
    analyze({
      ...pages,
      "ui/edge/proxy.ts":
        'export { type Handler } from "../functions/api/index.js";',
    }).some((finding) => finding.rule === "cycle"),
  );
});

test("Angular features keep private modules inside their feature and shell composition", () => {
  const files = {
    "ui/src/app.ts":
      'import "./history/history-store"; import "./history/data-access";',
    "ui/src/history/history-store.ts": 'import "./history-reader";',
    "ui/src/history/history-reader.ts": "",
    "ui/src/history/data-access/index.ts": 'export * from "./implementation";',
    "ui/src/history/data-access/implementation.ts": "",
    "ui/src/history/state/index.d.ts": "export interface Token {}",
    "ui/src/history/operation.ts": "",
    "ui/src/owner-access/owner-session.ts": "",
    "ui/src/infrastructure/page.ts":
      'import type { Operation } from "../history/operation"; import "../owner-access/owner-session";',
  };
  assert.deepEqual(analyze(files), []);
  for (const source of [
    'import "../history/history-store";',
    'import type { Reader } from "../history/history-reader.js";',
    'void import("../history/data-access");',
    'import type { Token } from "../history/state";',
  ]) {
    assert.ok(
      analyze({ ...files, "ui/src/infrastructure/page.ts": source }).some(
        (finding) => finding.rule === "ui-feature",
      ),
      source,
    );
  }
  for (const barrel of [
    'export * from "./history-store";',
    'import { HistoryStore as Store } from "./history-store"; export { Store as History };',
    'import * as Store from "./history-store"; export default Store;',
    'import { HistoryStore } from "./history-store"; export const Store = HistoryStore;',
    'export type Reader = import("./history-reader").Reader;',
    'export const reader = import("./history-reader");',
  ]) {
    assert.ok(
      analyze({ ...files, "ui/src/history/index.ts": barrel }).some(
        (finding) => finding.rule === "ui-feature",
      ),
      barrel,
    );
  }
});

test("Angular presentational components depend on presentation types and inputs", () => {
  const component = "ui/src/history/components/detail/detail.ts";
  const files = {
    [component]: 'import type { Operation } from "../../operation";',
    "ui/src/history/operation.ts": "",
    "ui/src/history/history-store.ts": "",
    "ui/src/history/history-data-access.ts": "",
    "ui/src/history/history-reader.ts": "",
    "ui/src/history/state/index.d.ts": "export interface Token {}",
    "ui/src/history/page.ts":
      'import "./history-store"; import "./components/detail/detail";',
  };
  assert.deepEqual(analyze(files), []);
  for (const source of [
    'import "../../history-store";',
    'void import("../../history-data-access");',
    'type Reader = import("../../history-reader").HistoryReader;',
    'import type { Token } from "../../state";',
  ]) {
    assert.ok(
      analyze({ ...files, [component]: source }).some(
        (finding) =>
          finding.file === component && finding.rule === "ui-presentation",
      ),
      source,
    );
  }
});

test("browser declaration files stay outside the runtime graph", () => {
  const files = {
    "ui/src/main.ts": 'import "./helper.js";',
    "ui/src/helper.d.ts": "export declare const version: string;",
  };
  assert.deepEqual(analyze(files), []);
  assert.ok(
    analyze({ ...files, "ui/src/helper.js": 'import "./main";' }).some(
      (finding) => finding.rule === "cycle",
    ),
  );
});

test("Pages follows an explicit JavaScript file before TypeScript substitution", () => {
  const findings = analyze({
    "ui/functions/api/index.ts": 'export * from "../../edge/proxy.js";',
    "ui/edge/proxy.ts": "",
    "ui/edge/proxy.js": 'import "../functions/api/index.js";',
  });
  assert.ok(findings.some((finding) => finding.rule === "cycle"));
});

test("inline type imports and re-exports still form runtime cycles", () => {
  const files = {
    "scripts/a.ts": 'import { type B } from "./b.ts"; export type A = B;',
    "scripts/b.ts": 'export { type A } from "./a.ts"; export type B = string;',
  };
  assert.ok(analyze(files).some((finding) => finding.rule === "cycle"));
  assert.deepEqual(
    analyze({
      ...files,
      "scripts/a.ts": 'import type { B } from "./b.ts"; export type A = B;',
    }),
    [],
  );
  assert.deepEqual(
    analyze({
      ...files,
      "scripts/b.ts":
        'export type { A } from "./a.ts"; export type B = string;',
    }),
    [],
  );
});

test("application imports use the owned TypeScript source path", () => {
  const owner = "src/application/history/index.ts";
  const files = {
    "src/application/history/api.ts": "",
    "src/trial/executor.ts": "",
  };
  assert.deepEqual(analyze({ ...files, [owner]: 'import "./api.ts";' }), []);
  assert.deepEqual(analyze({ ...files, [owner]: 'import "./api.js";' }), []);
  assert.ok(
    analyze({ ...files, [owner]: 'import "../../trial/executor.js";' }).some(
      (finding) => finding.file === owner && finding.rule === "architecture",
    ),
  );
  assert.ok(
    analyze({ ...files, [owner]: 'import "../../trial/executor.ts";' }).some(
      (finding) => finding.file === owner && finding.rule === "architecture",
    ),
  );
});

test("declaration-level type imports and re-exports still obey module ownership", () => {
  const owner = "src/application/history/index.ts";
  for (const declaration of [
    'import type { Executor } from "../../trial/executor.ts";',
    'export type { Executor } from "../../trial/executor.ts";',
  ]) {
    const findings = analyze({
      [owner]: declaration,
      "src/trial/executor.ts": "",
    });
    assert.ok(
      findings.some(
        (finding) => finding.file === owner && finding.rule === "architecture",
      ),
      declaration,
    );
  }
});

test("repository import spelling covers backend tests without imposing production ownership", () => {
  const testFile = "tests/integration/example.test.ts";
  const productionFile = "scripts/main.ts";
  const sources = {
    "tests/fakes/example.ts": "",
    "scripts/fixture.ts": "",
    "tests/harness.test.mjs": 'import "../tools/harness.mjs";',
  };
  const options = { requireTsExtensions: true };
  assert.deepEqual(
    analyze(
      {
        ...sources,
        [testFile]:
          'import "../fakes/example.ts"; import "node:assert/strict";',
        [productionFile]: 'import "./fixture.ts";',
      },
      options,
    ),
    [],
  );
  const findings = analyze(
    {
      ...sources,
      [testFile]: [
        'import "../fakes/example.js";',
        'export * from "../fakes/example";',
        'type Example = import("../fakes/example.js").Example;',
        'void import("../fakes/example.js");',
      ].join("\n"),
      [productionFile]: 'import "./fixture.js";',
    },
    options,
  );
  assert.deepEqual(
    findings.map(({ file, line, rule }) => [file, line, rule]),
    [
      [testFile, 1, "import-extension"],
      [testFile, 2, "import-extension"],
      [testFile, 3, "import-extension"],
      [testFile, 4, "import-extension"],
      [productionFile, 1, "import-extension"],
    ],
  );
});

test("quality sensor rejects disabled tests and real suppression comments, not fixture strings", () => {
  for (const text of [
    'test.skip("case",()=>{});',
    'test("case",{skip:true},()=>{});',
    'test.only("case",()=>{});',
    "// @ts-ignore\nconst x=1;",
  ])
    assert.ok(
      analyze({ "tests/a.test.ts": text }).some((x) => x.rule === "quality"),
    );
  assert.deepEqual(
    analyze({
      "tests/a.test.ts": 'const fixture="// @ts-ignore"; test("case",()=>{});',
    }),
    [],
  );
});

test("private indexed paths are blocked including nested and case variants", () => {
  for (const p of [
    ".env",
    ".env.local",
    "x/PRIVATE-input.json",
    "x/key.PEM",
    ".oci/config",
    "x/oci-admin.json",
    "x/neon-runtime.json",
  ])
    assert.equal(privatePath(p), true, p);
  for (const p of [
    "src/trial/runtime-probe.ts",
    ".env.example",
    "docs/oci-bootstrap.md",
  ])
    assert.equal(privatePath(p), false, p);
});

test("HTTP admission cannot reach the lifecycle adapter through a local import", () => {
  const errors = analyze({
    "src/trial/runtime-probe.ts": 'import "./synthetic-lifecycle.js";',
    "src/trial/synthetic-lifecycle.ts": "",
  });
  assert.ok(errors.some((error) => error.rule === "architecture"));
});

test("unsupported or malformed syntax fails instead of silently shrinking the inventory", () => {
  assert.ok(
    analyze({ "src/trial/deployment.ts": "export function broken( {" }).some(
      (error) => error.rule === "syntax",
    ),
  );
});

test("quality checks include literal bracket calls, quoted options and expected-error suppressions", () => {
  for (const text of [
    'test["skip"]("case",()=>{});',
    'test("case", {"only":true},()=>{});',
    "// @ts-expect-error\nconst x = 1;",
  ]) {
    assert.ok(
      analyze({ "tests/a.test.ts": text }).some(
        (error) => error.rule === "quality",
      ),
      text,
    );
  }
});

test("suppression detection distinguishes template text from actual comments after interpolation", () => {
  assert.ok(
    analyze({
      "tests/a.test.ts": `const x = \`foo \${1} bar\`;\n// @ts-ignore\nconst y=1;`,
    }).some((error) => error.rule === "quality"),
  );
  assert.deepEqual(
    analyze({ "tests/a.test.ts": `const x = \`foo \${1} // @ts-ignore\`;` }),
    [],
  );
});

test("state probe may use Alchemy HTTP state but cannot import administrator tooling", () => {
  assert.equal(
    analyze({
      "src/trial/state-probe.ts":
        "import { makeHttpStateStore } from 'alchemy/State/HttpStateStore';",
    }).length,
    0,
  );
  assert.ok(
    analyze({
      "src/trial/state-probe.ts":
        "import { readPrivateText } from '../../scripts/oci-files.js';",
      "scripts/oci-files.ts": "export const x = 1;",
    }).some((x) => x.rule === "architecture"),
  );
});

test("fenced adapter permits only Alchemy and Effect imports", () => {
  assert.deepEqual(
    analyze({
      "src/trial/fenced-state.ts":
        "import {StateStoreError} from 'alchemy/State/State';",
    }),
    [],
  );
  assert.ok(
    analyze({
      "src/trial/fenced-state.ts": "import {readFile} from 'node:fs';",
    }).some((x) => x.rule === "architecture"),
  );
});

test("hosted checkpoint owns admission, orchestration and composition edges", () => {
  const files = {
    "src/trial/checkpoint-index.ts":
      "import './checkpoint-handler.js'; import './checkpoint-run.js'; import {Client} from 'pg';",
    "src/trial/checkpoint-handler.ts":
      "import {createHash} from 'node:crypto';",
    "src/trial/checkpoint-run.ts":
      "import './fenced-state.js'; import './fenced-lifecycle.js';",
    "src/trial/fenced-state.ts": "",
    "src/trial/fenced-lifecycle.ts": "import {Plan} from 'alchemy';",
  };
  assert.deepEqual(analyze(files), []);
  assert.ok(
    analyze({
      ...files,
      "src/trial/checkpoint-handler.ts": "import './checkpoint-run.js';",
    }).some((x) => x.rule === "architecture"),
  );
  assert.ok(
    analyze({
      ...files,
      "src/trial/checkpoint-run.ts": "import {readFile} from 'node:fs';",
    }).some((x) => x.rule === "architecture"),
  );
});

test("ledger SQL port cannot import providers or administrator tooling", () => {
  assert.deepEqual(
    analyze({
      "src/trial/ledger.ts":
        "/** Parameterized port. */ export interface Port {}",
    }),
    [],
  );
  assert.ok(
    analyze({
      "src/trial/ledger.ts":
        "import {ObjectStorageClient} from 'oci-objectstorage';",
    }).some((x) => x.rule === "architecture"),
  );
});

test("OCI provider owns only engine and budgeted SDK boundary", () => {
  const files = {
    "src/providers/oci/bucket.ts":
      "import {Resource} from 'alchemy'; import './client.js';",
    "src/providers/oci/client.ts":
      "import {NoRetryConfigurationDetails} from 'oci-common'; import type {requests} from 'oci-objectstorage';",
  };
  assert.deepEqual(
    analyze(files).filter((x) => x.rule === "architecture"),
    [],
  );
  for (const [file, text] of /** @type {[string, string][]} */ ([
    ["src/providers/oci/bucket.ts", "import 'oci-objectstorage';"],
    ["src/providers/oci/client.ts", "import 'node:fs';"],
    ["src/trial/runtime-probe.ts", "import '../providers/oci/client.js';"],
  ]))
    assert.ok(
      analyze({ ...files, [file]: text }).some(
        (x) => x.rule === "architecture",
      ),
    );
});

test("trial object helper owns hashing and cannot bypass the SDK boundary", () => {
  const files = {
    "src/providers/oci/trial-object.ts":
      "import 'node:crypto'; import 'node:stream'; import './client.js'; import './bucket.js';",
    "src/providers/oci/client.ts": "",
    "src/providers/oci/bucket.ts": "",
  };
  assert.deepEqual(
    analyze(files).filter((x) => x.rule === "architecture"),
    [],
  );
  assert.ok(
    analyze({
      ...files,
      "src/providers/oci/trial-object.ts": "import 'oci-objectstorage';",
    }).some((x) => x.rule === "architecture"),
  );
});

test("trial admission cannot reach cloud SDKs or bypass preflight ownership", () => {
  const files = {
    "src/trial/api.ts":
      "import 'node:crypto'; import './preflight.js'; import type {TrialIntent} from './ledger.js';",
    "src/trial/preflight.ts": "",
    "src/trial/ledger.ts": "",
  };
  assert.deepEqual(
    analyze(files).filter((x) => x.rule === "architecture"),
    [],
  );
  assert.ok(
    analyze({
      ...files,
      "src/trial/api.ts": "import 'oci-objectstorage';",
    }).some((x) => x.rule === "architecture"),
  );
});

test("scheduled continuation separates admission, ledger state and OCI composition", () => {
  const files = {
    "src/trial/scheduled.ts": "import 'node:crypto';",
    "src/trial/executor.ts":
      "import 'node:crypto'; import './ledger.js'; import './executor-store.js'; import './executor-resources.js'; import './executor-decisions.js';",
    "src/trial/executor-decisions.ts":
      "import type { Phase } from './executor-store.js'; import { isMutationAction } from './ledger.js';",
    "src/trial/ledger.ts": "",
    "src/trial/executor-store.ts": "",
    "src/trial/executor-resources.ts": "",
  };
  assert.deepEqual(
    analyze(files).filter((x) => x.rule === "architecture"),
    [],
  );
  assert.ok(
    analyze({ ...files, "src/trial/scheduled.ts": "import 'pg';" }).some(
      (x) => x.rule === "architecture",
    ),
  );
  for (const source of [
    'import { executorStore } from "./executor-store.js";',
    'import "node:crypto";',
  ])
    assert.ok(
      analyze({ ...files, "src/trial/executor-decisions.ts": source }).some(
        (x) =>
          x.file === "src/trial/executor-decisions.ts" &&
          x.rule === "architecture",
      ),
    );
});

test("usage collector separates signed provider IO from durable warnings and admission", () => {
  const files = {
    "src/providers/oci/usage.ts":
      "import type {RequestSigner} from 'oci-common';",
    "src/trial/warnings.ts":
      "import './ledger.js'; import '../providers/oci/usage.js';",
    "src/trial/ledger.ts": "",
  };
  assert.deepEqual(
    analyze(files).filter((x) => x.rule === "architecture"),
    [],
  );
  assert.ok(
    analyze({ ...files, "src/trial/warnings.ts": "import 'pg';" }).some(
      (x) => x.rule === "architecture",
    ),
  );
});

test("live roots allow reviewed transports but reject synthetic and administrator coupling", () => {
  const controls = {
    "src/trial/live-index.ts":
      'import "./live-hosted.js"; import "./live-runtime.js";',
    "src/trial/live-environment.ts":
      'import "node:crypto"; import "../storage/postgres/runtime-access.js";',
    "src/trial/live-hosted.ts":
      'import "./live-environment.js"; import "./scheduled.js";',
    "src/trial/live-runtime.ts":
      'import "oci-common"; import "pg"; import "../providers/oci/client.js"; import "../storage/postgres/runtime-access.js"; import "./executor.js"; import "./preflight.js";',
    "src/trial/executor-store.ts":
      'import { isRetainedAllowanceException } from "./preflight.js";',
    "src/trial/preflight.ts": "",
    "src/trial/live-admission.ts": "",
    "src/trial/executor-hosted.ts":
      'import "../storage/postgres/runtime-access.js";',
    "src/storage/postgres/runtime-access.ts":
      "/** Shared restricted SQL check. */ export const restricted = true;",
  };
  assert.deepEqual(
    analyze({
      ...controls,
      "src/trial/scheduled.ts": "",
      "src/providers/oci/client.ts": "",
      "src/trial/executor.ts": "",
    }),
    [],
  );
  /** @type {[string, string][]} */
  const rejected = [
    ["src/trial/live-index.ts", 'import "../../scripts/oci-admin-setup.js";'],
    ["src/trial/live-hosted.ts", 'import "oci-common";'],
    ["src/trial/live-hosted.ts", 'import "./preflight.js";'],
    ["src/trial/live-runtime.ts", 'import "./executor-synthetic.js";'],
    ["src/trial/executor-store.ts", 'import "./live-admission.js";'],
    ["src/storage/postgres/runtime-access.ts", 'import "node:fs";'],
  ];
  for (const [file, text] of rejected)
    assert.ok(
      analyze({ "src/trial/preflight.ts": "", [file]: text }).some(
        (f) => f.rule === "architecture",
      ),
    );
});

test("live admission owns metering and cannot import credentials from administrator scripts", () => {
  const files = {
    "src/trial/live-admission.ts":
      'import "node:crypto"; import "./api.js"; import "./ledger.js";',
    "src/trial/api.ts": "",
    "src/trial/ledger.ts": "",
    "src/providers/oci/readiness.ts":
      'import type { RequestSigner } from "oci-common";',
  };
  assert.deepEqual(analyze(files), []);
  assert.ok(
    analyze({
      ...files,
      "src/trial/live-admission.ts": 'import "../../scripts/oci-setup.js";',
    }).some((x) => x.rule === "architecture"),
  );
  assert.ok(
    analyze({
      ...files,
      "src/providers/oci/readiness.ts": 'import "node:fs";',
    }).some((x) => x.rule === "architecture"),
  );
});

test("Inventory HTTP uses its read port and leaves database wiring to its entry point", () => {
  const files = {
    "contracts/inventory.ts": "",
    "src/application/inventory/index.ts":
      'import "./api.ts"; import "../retained-trial-ledger/inventory.ts";',
    "src/application/inventory/api.ts":
      'import "node:crypto"; import type { InventoryReader } from "./contract.ts";',
    "src/application/inventory/contract.ts":
      'export { decodeInventoryPage } from "../../../contracts/inventory.ts";',
    "src/application/retained-trial-ledger/inventory.ts":
      'import "./hosted-postgres.ts"; import "../inventory/contract.ts"; import "./sql.ts";',
    "src/application/retained-trial-ledger/hosted-postgres.ts": 'import "pg";',
    "src/application/retained-trial-ledger/sql.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const dependency of [
    "pg",
    "oci-common",
    "../retained-trial-ledger/inventory.ts",
  ]) {
    assert.ok(
      analyze({
        ...files,
        "src/application/inventory/api.ts": `import "${dependency}";`,
      }).some((finding) => finding.rule === "architecture"),
      dependency,
    );
  }
});

test("History and Retry composition can use retained capabilities but cannot import a SQL driver", () => {
  for (const [capability, entry, connection, operations, compose] of [
    [
      "history",
      "historyReader",
      "./hosted-postgres.js",
      'return { list: () => db.query("SELECT berth_executor.history_page(null,20)") };',
      "historyReader({}).list();",
    ],
    [
      "retry",
      "retainedRetrySession",
      "./hosted-postgres.js",
      'return (work) => work({ ledger: { status: (id) => db.query("SELECT berth_retry.status($1)", [id]) } });',
      'retainedRetrySession({})(({ ledger }) => ledger.status("fixture"));',
    ],
  ]) {
    const runtime = `src/application/${capability}/runtime.ts`;
    const adapter = `src/application/retained-trial-ledger/${capability}.ts`;
    const sources = {
      "src/application/retained-trial-ledger/hosted-postgres.ts":
        'import "pg";',
      "src/storage/postgres/runtime-access.ts": "",
      [adapter]: `import { openDatabase } from "${connection}";
      /** Provide one retained operation. */
      export function ${entry}(_env) {
        const db = openDatabase();
        ${operations}
      }`,
      [runtime]: `import { ${entry} } from "../retained-trial-ledger/${capability}.js"; ${compose}`,
    };
    assert.ok(
      analyze({
        [adapter]: "",
        [runtime]:
          'import { Client } from "pg"; const db = new Client(); db.query(["SELECT ", "berth_executor", ".history_page(null,20)"].join(""));',
      }).some(
        (finding) =>
          finding.file === runtime && finding.rule === "architecture",
      ),
      runtime,
    );
    assert.deepEqual(analyze(sources), []);
  }
});

test("history boundaries permit only the read composition and reject provider or execution coupling", () => {
  const adapter = "src/application/retained-trial-ledger/";
  const sources = {
    "contracts/inventory.ts": "",
    "src/application/history/index.ts":
      'import "./api.js"; import "./runtime.js";',
    "src/application/history/api.ts":
      'import type { HistoryRead } from "./contract.js";',
    "src/application/history/contract.ts": 'import "effect/Schema";',
    "src/application/history/runtime.ts":
      'import type { HistoryRead } from "./contract.js"; import "../retained-trial-ledger/history.js";',
    [`${adapter}history.ts`]:
      'import "./hosted-postgres.js"; import "../history/contract.js"; import "./sql.js";',
    [`${adapter}inventory.ts`]:
      'import "../inventory/contract.js"; import "./sql.js"; const query = "SELECT berth_inventory.inventory_page($1,$2)";',
    [`${adapter}retry.ts`]: 'import "../retry/contract.js"; import "./sql.js";',
    [`${adapter}sql.ts`]: "",
    [`${adapter}hosted-postgres.ts`]: 'import "pg";',
    "src/application/inventory/contract.ts":
      'export { decodeInventoryPage } from "../../../contracts/inventory.js";',
    "src/application/retry/contract.ts": "",
    "src/storage/postgres/runtime-access.ts": "",
    "src/trial/executor-store.ts": "",
    "src/trial/executor.ts": "",
    "src/trial/live-runtime.ts": "",
    "src/providers/oci/client.ts": "",
  };
  assert.deepEqual(analyze(sources), []);
  for (const [file, text] of /** @type {[string, string][]} */ ([
    ["src/application/history/index.ts", 'import "../../trial/executor.js";'],
    [
      "src/application/history/index.ts",
      'import "../../trial/live-runtime.js";',
    ],
    [
      "src/application/history/index.ts",
      'import "../../providers/oci/client.js";',
    ],
    [
      "src/application/history/runtime.ts",
      "const query = `SELECT BERTH_USAGE.report($1)`;",
    ],
    [
      "src/application/history/runtime.ts",
      'const query = `SELECT "berth_executor".history_page($1,$2)`;',
    ],

    [
      "src/application/history/runtime.ts",
      'import "../../trial/executor-store.js";',
    ],
    [
      "src/application/history/runtime.ts",
      'import "../retained-trial-ledger/retry.js";',
    ],
    [
      "src/application/history/runtime.ts",
      'import type { HistoryRead } from "./api.js";',
    ],
    ["src/application/history/contract.ts", 'import "./api.js";'],
    [
      `${adapter}history.ts`,
      'import type { HistoryRead } from "../history/api.js";',
    ],
    [
      "src/application/inventory/contract.ts",
      'import "../retained-trial-ledger/retry.js";',
    ],
    [`${adapter}inventory.ts`, 'import "../../trial/executor-store.js";'],
    [`${adapter}history.ts`, 'import "../../trial/executor-security.js";'],
    [
      `${adapter}history.ts`,
      'import "../../storage/postgres/runtime-access.js";',
    ],
    [`${adapter}history.ts`, 'import "pg";'],
    [
      "src/application/history/runtime.ts",
      'import "../retained-trial-ledger/hosted-postgres.js";',
    ],
    [
      "src/storage/postgres/runtime-access.ts",
      'import "../../trial/executor.js";',
    ],
    [
      "src/application/history/runtime.ts",
      'const query = "SELECT berth_executor.history_page($1,$2)";',
    ],
    ["src/trial/executor-store.ts", 'import "../application/history/api.js";'],
  ])) {
    assert.ok(
      analyze({
        ...sources,
        "src/trial/executor-security.ts": "",
        [file]: text,
      }).some((error) => error.file === file && error.rule === "architecture"),
      file,
    );
  }
});

test("retry boundaries permit the read-only observer and reject executor coupling", () => {
  const sources = {
    "src/http/empty-control.ts": "",
    "src/trial/live-hosted.ts": 'import "../http/empty-control.js";',
    "src/application/retry/api.ts":
      'import "../../http/empty-control.js"; import "./contract.js"; import "./continuation.js";',
    "src/application/retry/continuation.ts":
      'import "effect/Schema"; import "./contract.js";',
    "src/application/retry/contract.ts":
      'import "effect/Schema"; import type { RetryObservation } from "./observation.js";',
    "src/application/retry/index.ts":
      'import "./api.js"; import "./runtime.js";',
    "src/application/retry/runtime.ts":
      'import "./reconciliation.js"; import "./continuation.js"; import type { RetryAction } from "./contract.js"; import "../retained-trial-ledger/retry.js"; import "../../providers/oci/retry-observation.js"; import type { RetryObserver } from "./observation.js";',
    "src/application/retry/reconciliation.ts":
      'import type { RetryAction, RetryLedger } from "./contract.js"; import type { RetryObserver } from "./observation.js";',
    "src/application/retained-trial-ledger/retry.ts":
      'import "../retry/contract.js"; import "../retry/continuation.js"; import "./sql.js";',
    "src/application/retained-trial-ledger/sql.ts": "",
    "src/application/retry/observation.ts": "",
    "src/providers/oci/retry-observation.ts":
      'import "effect/Schema"; import type { RetryObserver } from "../../application/retry/observation.js"; import "./bucket-evidence.js";',
    "src/providers/oci/bucket-evidence.ts": 'import "effect/Schema";',
    "src/providers/oci/bucket.ts": 'import "./bucket-evidence.js";',
    "src/providers/oci/client.ts": "",
    "src/trial/executor.ts": "",
  };
  assert.deepEqual(analyze(sources), []);
  for (const [file, text] of /** @type {[string, string][]} */ ([
    [
      "src/application/retry/continuation.ts",
      'import "../../trial/executor.js";',
    ],
    [
      "src/application/retry/continuation.ts",
      'import "../../providers/oci/client.js";',
    ],
    ["src/application/retry/contract.ts", 'import "../../trial/executor.js";'],
    ["src/trial/live-hosted.ts", 'import "../application/retry/contract.js";'],
    ["src/application/retry/runtime.ts", 'import "../../trial/executor.js";'],
    [
      "src/application/retry/runtime.ts",
      'import "../retained-trial-ledger/sql.js";',
    ],
    [
      "src/application/retry/reconciliation.ts",
      'import "../retained-trial-ledger/retry.js";',
    ],
    [
      "src/application/retry/reconciliation.ts",
      'import type { RetryAction } from "./api.js";',
    ],
    [
      "src/application/retry/contract.ts",
      'import type { RetryObservation } from "../../providers/oci/retry-observation.js";',
    ],
    [
      "src/application/retry/reconciliation.ts",
      'import { retryObserver } from "../../providers/oci/retry-observation.js";',
    ],
    [
      "src/application/retry/observation.ts",
      'import type { RetryScope } from "../../providers/oci/retry-observation.js";',
    ],
    [
      "src/providers/oci/retry-observation.ts",
      'import type { RetryLedger } from "../../application/retry/contract.js";',
    ],
    ["src/providers/oci/retry-observation.ts", 'import "./client.js";'],
    ["src/providers/oci/bucket-evidence.ts", 'import "./client.js";'],
  ])) {
    assert.ok(
      analyze({ ...sources, [file]: text }).some(
        (error) => error.rule === "architecture",
      ),
      file,
    );
  }
});

test("owner usage collector and browser share only the dependency-free usage contract", () => {
  const contract = "ui/src/infrastructure/hosting-usage-contract.ts";
  const collector = "scripts/hosting-usage.ts";
  const files = {
    [contract]: "",
    [collector]: 'import "../ui/src/infrastructure/hosting-usage-contract.ts";',
    "ui/src/infrastructure/usage-store.ts":
      'import "./hosting-usage-contract";',
    "ui/src/infrastructure/hosting-usage-model.ts": "",
    "scripts/other.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  assert.ok(
    analyze({
      ...files,
      [contract]: 'import "./hosting-usage-model";',
    }).some(
      (finding) => finding.file === contract && finding.rule === "architecture",
    ),
  );
  assert.ok(
    analyze({ ...files, "scripts/other.ts": files[collector] }).some(
      (finding) =>
        finding.file === "scripts/other.ts" && finding.rule === "architecture",
    ),
  );
});

test("managed owner intake construction belongs to the standalone receipt command", () => {
  const intake = "src/managed-bucket/owner-intake.ts";
  const command = "scripts/managed-bucket-owner-receipt.ts";
  const files = {
    [intake]: "",
    [command]:
      'import { managedBucketOwnerIntake } from "../src/managed-bucket/owner-intake.ts";',
    "src/managed-bucket/host.ts": "",
    "scripts/other.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const [file, source] of /** @type {[string, string][]} */ ([
    ["src/managed-bucket/host.ts", 'import "./owner-intake.ts";'],
    ["scripts/other.ts", 'import "../src/managed-bucket/owner-intake.ts";'],
    ["scripts/other.ts", 'import "./managed-bucket-owner-receipt.ts";'],
  ])) {
    assert.ok(
      analyze({ ...files, [file]: source }).some(
        (finding) => finding.file === file && finding.rule === "architecture",
      ),
      source,
    );
  }
});

test("Setup activation owns its private runtime and dependency-free wire contract", () => {
  const contract = "contracts/setup-target.ts";
  const verification = "contracts/setup-oci-verification.ts";
  const verificationAdapter = "src/storage/postgres/setup-oci-verification.ts";
  const readiness = "contracts/setup-readiness.ts";
  const host = "src/managed-bucket/host.ts";
  const api = "src/managed-bucket/setup-target.ts";
  const adapter = "src/storage/postgres/setup-target.ts";
  const browser = "ui/src/setup/setup-neon-data-access.ts";
  const sources = {
    [contract]: "",
    [verification]: 'import "./setup-target.js";',
    [readiness]: 'import "./setup-target.js";',
    [host]:
      'import "./setup-target.ts"; import "../storage/postgres/setup-target.ts"; import "../storage/postgres/setup-oci-verification.ts";',
    [api]:
      'import "node:crypto"; import "../../contracts/setup-target.ts"; import "../../contracts/setup-readiness.ts"; import "../../contracts/setup-oci-verification.ts"; import "../http/bounded-json.ts";',
    [adapter]:
      'import "../../../contracts/setup-target.ts"; import "./managed-bucket-database.ts";',
    [verificationAdapter]:
      'import "../../../contracts/setup-oci-verification.ts"; import "./managed-bucket-database.ts";',
    [browser]:
      'import "../../../contracts/setup-target"; import "../../../contracts/setup-oci-verification";',
    "src/http/bounded-json.ts": "",
    "src/storage/postgres/managed-bucket-database.ts": "",
  };
  assert.deepEqual(analyze(sources), []);
  for (const [file, source] of /** @type {[string, string][]} */ ([
    [contract, 'import "../src/storage/postgres/setup-target.ts";'],
    [readiness, 'import "../src/storage/postgres/setup-target.ts";'],
    [api, 'import "pg";'],
    [
      verification,
      'import "../src/storage/postgres/setup-oci-verification.ts";',
    ],
    [verificationAdapter, 'import "pg";'],
    [
      api,
      'import type { postgresSetupTarget } from "../storage/postgres/setup-target.ts";',
    ],
    [browser, 'import "../../../src/managed-bucket/setup-target.ts";'],
  ])) {
    assert.ok(
      analyze({ ...sources, [file]: source }).some(
        (finding) => finding.file === file && finding.rule === "architecture",
      ),
      file,
    );
  }
});

test("OCI storage adapters share a neutral wire contract with no dependencies", () => {
  const wire = "contracts/oci-storage.ts";
  const bridge = "ui/contracts/oci-storage.ts";
  const application = "src/application/oci-storage/contract.ts";
  const files = {
    [wire]: "",
    [bridge]:
      'export { decodeStorageSnapshot } from "../../contracts/oci-storage.js";',
    [application]:
      'export type { StorageSnapshot } from "../../../contracts/oci-storage.ts";',
  };
  assert.deepEqual(analyze(files), []);
  for (const [file, source] of Object.entries({
    [wire]: 'import "../ui/contracts/oci-storage.js";',
    [bridge]:
      'export type { StorageSnapshot } from "../../src/application/oci-storage/contract.js";',
    [application]:
      'export type { StorageSnapshot } from "../../../ui/contracts/oci-storage.ts";',
  })) {
    assert.ok(
      analyze({ ...files, [file]: source }).some(
        (finding) => finding.file === file && finding.rule === "architecture",
      ),
      file,
    );
  }
});

test("Inventory adapters share the wire projection and its neutral History fields", () => {
  const wire = "contracts/inventory.ts";
  const fields = "contracts/history-fields.ts";
  const bridge = "ui/contracts/inventory.ts";
  const fieldsBridge = "ui/contracts/history-fields.ts";
  const application = "src/application/inventory/contract.ts";
  const files = {
    [wire]: 'import { isOperationId } from "./history-fields.js";',
    [fields]: "",
    [bridge]:
      'export { decodeInventoryPage } from "../../contracts/inventory.js";',
    [fieldsBridge]:
      'export { isOperationId } from "../../contracts/history-fields.js";',
    "ui/edge/read-proxy.ts":
      'import { isOperationId } from "../contracts/history-fields.js";',
    [application]:
      'export type { InventoryPage } from "../../../contracts/inventory.ts";',
    "src/application/history/contract.ts":
      'import { isOperationId } from "../../../contracts/history-fields.ts";',
  };
  assert.deepEqual(analyze(files), []);
  for (const [file, source] of Object.entries({
    [wire]: 'import "../ui/contracts/inventory.js";',
    [fields]: 'import "./inventory.js";',
    [bridge]:
      'export type { InventoryPage } from "../../src/application/inventory/contract.js";',
    [fieldsBridge]: 'export { decodeInventoryPage } from "./inventory.js";',
    [application]:
      'export type { InventoryPage } from "../../../ui/contracts/inventory.ts";',
  })) {
    assert.ok(
      analyze({ ...files, [file]: source }).some(
        (finding) => finding.file === file && finding.rule === "architecture",
      ),
      file,
    );
  }
});

test("OCI Monitoring can validate timestamps with the neutral History fields", () => {
  const usage = "src/providers/oci/usage.ts";
  const readiness = "src/providers/oci/readiness.ts";
  const fields = "contracts/history-fields.ts";
  const contract = "src/application/history/contract.ts";
  const files = {
    [usage]:
      'import { validTimestamp } from "../../../contracts/history-fields.ts";',
    [readiness]: "",
    [fields]: "",
    [contract]: "",
  };
  assert.deepEqual(analyze(files), []);
  for (const [file, source] of Object.entries({
    [readiness]: files[usage],
    [usage]: 'import "../../application/history/contract.ts";',
  })) {
    assert.ok(
      analyze({ ...files, [file]: source }).some(
        (finding) => finding.file === file && finding.rule === "architecture",
      ),
      file,
    );
  }
});

test("OCI monthly usage report parsing stays within the fixed allowance collector", () => {
  const parser = "src/providers/oci/monthly-usage-report.ts";
  const collector = "src/providers/oci/storage-evidence.ts";
  const application = "src/application/oci-storage/contract.ts";
  const files = {
    [parser]: 'import "../../application/oci-storage/contract.ts";',
    [collector]: 'import "./monthly-usage-report.ts";',
    [application]: "",
  };
  assert.deepEqual(analyze(files), []);
  for (const [file, source] of Object.entries({
    [parser]: 'import "oci-common";',
    [application]: 'import "../../providers/oci/monthly-usage-report.ts";',
  })) {
    assert.ok(
      analyze({ ...files, [file]: source }).some(
        (finding) => finding.file === file && finding.rule === "architecture",
      ),
      file,
    );
  }
});

test("retained trial readers and OCI transports may reuse only their reviewed HTTP helpers", () => {
  const files = {
    "src/http/bounded-json.ts": "",
    "src/http/empty-control.ts": "",
    "src/trial/admission-request.ts": "import '../http/bounded-json.js';",
    "src/trial/schedule-envelope.ts": "import '../http/bounded-json.js';",
    "src/trial/scheduled.ts": "import './schedule-envelope.js';",
    "src/trial/api.ts": "import './admission-request.js';",
    "src/trial/live-hosted.ts": "import './admission-request.js';",
    "src/trial/live-runtime.ts":
      "import type { TrialAdmissionRequest } from './admission-request.js';",
    "src/trial/runtime-probe.ts":
      "import './schedule-envelope.js'; import '../http/empty-control.js';",
    "src/trial/checkpoint-handler.ts":
      "import './schedule-envelope.js'; import '../http/empty-control.js';",
    "src/providers/oci/readiness.ts": "import '../../http/bounded-json.js';",
    "src/providers/oci/usage.ts": "import '../../http/bounded-json.js';",
    "src/providers/oci/client.ts":
      "import '../../http/bounded-json.js'; import './response-receipt.js';",
    "src/providers/oci/bucket-name-refresh.ts":
      "import './response-receipt.js';",
    "src/providers/oci/storage-evidence.ts": "import './response-receipt.js';",
    "src/providers/oci/response-receipt.ts": "",
    "src/trial/state-probe.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const [owner, forbidden] of /** @type {[string, string][]} */ ([
    ["src/trial/scheduled.ts", "../http/empty-control.js"],
    ["src/trial/api.ts", "../http/empty-control.js"],
    ["src/trial/admission-request.ts", "./live-runtime.js"],
    ["src/trial/schedule-envelope.ts", "./live-hosted.js"],
    ["src/trial/runtime-probe.ts", "./checkpoint-handler.js"],
    ["src/trial/checkpoint-handler.ts", "./scheduled.js"],
    ["src/providers/oci/readiness.ts", "../../http/empty-control.js"],
    ["src/providers/oci/usage.ts", "../../http/empty-control.js"],
    ["src/providers/oci/client.ts", "../../http/empty-control.js"],
    ["src/providers/oci/response-receipt.ts", "./client.js"],
    ["src/trial/state-probe.ts", "../http/bounded-json.js"],
  ]))
    assert.ok(
      analyze({ ...files, [owner]: `import '${forbidden}';` }).some(
        (finding) => finding.rule === "architecture" && finding.file === owner,
      ),
      owner,
    );
});

test("the name refresh workflow uses application ports and rejects provider, database and trial imports", () => {
  const workflow = "src/application/bucket-name-refresh/refresh.ts";
  const storage = "src/storage/postgres/bucket-name-refresh.ts";
  const files = {
    [workflow]: 'import type { NameRefreshProvider } from "./contract.ts";',
    [storage]:
      'import type { NameRefreshLedger } from "../../application/bucket-name-refresh/contract.ts";',
    "src/application/bucket-name-refresh/contract.ts": "",
    "src/providers/oci/client.ts": "",
    "src/trial/executor.ts": "",
  };
  assert.deepEqual(analyze(files), []);
  for (const specifier of [
    "../../providers/oci/client.ts",
    "../../storage/postgres/bucket-name-refresh.ts",
    "../../trial/executor.ts",
    "pg",
  ]) {
    assert.ok(
      analyze({
        ...files,
        [workflow]: `${files[workflow]}\nimport ${JSON.stringify(specifier)};`,
      }).some(({ file, rule }) => file === workflow && rule === "architecture"),
      specifier,
    );
  }
});
