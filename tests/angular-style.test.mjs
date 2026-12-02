import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ESLint } from "eslint";

const lint = new ESLint({ overrideConfigFile: "ui/eslint.angular.mjs" });
const uiLint = new ESLint();

async function rulesFor(
  /** @type {string} */ source,
  /** @type {string} */ filePath,
  eslint = lint,
) {
  const [result] = await eslint.lintText(source, { filePath });
  assert.ok(result);
  return result.messages.map(({ ruleId }) => ruleId);
}

test("Angular lint rejects inline component files and selector conventions", async () => {
  const rules = await rulesFor(
    `import { Component as View } from "@angular/core";
@View({ selector: "app-example", template: "<p>Example</p>", styleUrl: "./app.css" })
export class Example {}`,
    "ui/src/app.ts",
  );
  assert.ok(rules.includes("berth/component-files"));

  assert.deepEqual(
    await rulesFor(
      `import { Component } from "@angular/core";
@Component({ selector: "app-example", templateUrl: "./app.html" })
export class App {}`,
      "ui/src/app.ts",
    ),
    ["@angular-eslint/component-selector"],
  );
});

test("Angular lint accepts the shell and rejects template type escapes", async () => {
  const [shell] = await lint.lintFiles("ui/src/app.ts");
  assert.equal(shell?.errorCount, 0);
  assert.deepEqual(
    await rulesFor("<p>{{ $any(value) }}</p>", "ui/src/app.html"),
    ["@angular-eslint/template/no-any"],
  );
});

test("Angular lint rejects a mismatched style file and runtime selector rewriting", async () => {
  for (const [style, encapsulation] of [
    ["other.css", "None"],
    ["app.css", "Emulated"],
  ]) {
    assert.deepEqual(
      await rulesFor(
        `import { Component, ViewEncapsulation } from "@angular/core";
@Component({ selector: "berth-app", templateUrl: "./app.html", styleUrl: "./${style}", encapsulation: ViewEncapsulation.${encapsulation} })
export class App {}`,
        "ui/src/app.ts",
      ),
      ["berth/component-files"],
    );
  }
});

test("Angular lint checks component basenames and colocated files for namespace imports", async () => {
  assert.deepEqual(
    await rulesFor(
      `import * as ng from "@angular/core";
@ng.Component({ selector: "berth-missing", templateUrl: "./missing.html" })
export class Missing {}`,
      "ui/src/missing.ts",
    ),
    ["berth/component-files"],
  );
});

test("Angular lint requires a matching basename and both sibling component files", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "berth-angular-style-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const directory = join(cwd, "ui/src");
  await mkdir(directory, { recursive: true });

  const fixtureLint = new ESLint({
    cwd,
    overrideConfigFile: resolve("ui/eslint.angular.mjs"),
  });
  const filePath = "ui/src/example-panel.ts";
  const source = `import * as ng from "@angular/core";
@ng.Component({ selector: "berth-example-panel", "templateUrl": "./example-panel.html" })
export class ExamplePanel {}`;

  const template = join(directory, "example-panel.html");
  const stylesheet = join(directory, "example-panel.css");
  await writeFile(template, "<p>Example</p>");

  assert.deepEqual(await rulesFor(source, filePath, fixtureLint), [
    "berth/component-files",
  ]);

  await writeFile(stylesheet, "");
  assert.deepEqual(await rulesFor(source, filePath, fixtureLint), []);

  assert.deepEqual(
    await rulesFor(
      source.replace("class ExamplePanel", "class OtherPanel"),
      filePath,
      fixtureLint,
    ),
    ["berth/component-files"],
  );

  await rm(template);
  assert.deepEqual(await rulesFor(source, filePath, fixtureLint), [
    "berth/component-files",
  ]);
});

test("Angular lint rejects component CSS metadata and requires a direct relative template URL", async () => {
  for (const metadata of [
    'template: "<p>Inline</p>"',
    '"styles": [":host {}"]',
    'styleUrl: "./app.css"',
    '["styleUrls"]: ["./app.css"]',
    '...{ styleUrl: "./app.css" }',
    '[styleKey]: "./app.css"',
    'get styles() { return [":host {}"]; }',
    'templateUrl: "./other.html"',
  ]) {
    assert.deepEqual(
      await rulesFor(
        `import { Component as View } from "@angular/core";
@View({ selector: "berth-app", templateUrl: "./app.html", ${metadata} })
export class App {}`,
        "ui/src/app.ts",
      ),
      ["berth/component-files"],
      metadata,
    );
  }

  assert.deepEqual(
    await rulesFor(
      `import { Component as View } from "@angular/core";
@View({ selector: "berth-app", templateUrl: "../src/app.html" })
export class App {}`,
      "ui/src/app.ts",
    ),
    ["berth/component-files"],
  );
});

test("Angular lint groups component and directive fields before methods", async () => {
  for (const { declaration, filePath } of [
    {
      declaration: `import { Component as View } from "@angular/core";
@View({ selector: "berth-app", templateUrl: "./app.html" })
export class App`,
      filePath: "ui/src/app.ts",
    },
    {
      declaration: `import * as ng from "@angular/core";
@ng.Directive({ selector: "[berthExample]" })
export class Example`,
      filePath: "ui/src/example.ts",
    },
  ]) {
    assert.deepEqual(
      await rulesFor(
        `${declaration} { update() {} private complete = false; }`,
        filePath,
      ),
      ["berth/member-order"],
    );

    assert.deepEqual(
      await rulesFor(
        `${declaration} { private complete = false; update() {} }`,
        filePath,
      ),
      [],
    );
  }
});

test("Angular lint confines browser bootstrap to the root main.ts", async () => {
  const bootstrap = `import { bootstrapApplication as bootstrap } from "@angular/platform-browser";
bootstrap(App);`;
  assert.deepEqual(await rulesFor(bootstrap, "ui/src/main.ts"), []);
  assert.deepEqual(await rulesFor(bootstrap, "ui/src/example/main.ts"), [
    "no-restricted-imports",
  ]);
  assert.deepEqual(
    await rulesFor(
      'import { provideCssVarNamespacing } from "@angular/platform-browser";',
      "ui/src/main.ts",
    ),
    ["no-restricted-imports"],
  );
});

test("Angular template lint prefers direct class and style bindings", async () => {
  const filePath = "ui/src/app.html";
  assert.deepEqual(
    await rulesFor(
      '<p [ngClass]="{active: active()}" [ngStyle]="{width: width()}"></p>',
      filePath,
    ),
    [
      "@angular-eslint/template/prefer-class-binding",
      "@angular-eslint/template/prefer-style-binding",
    ],
  );

  assert.deepEqual(
    await rulesFor(
      '<p [class.active]="active()" [style.width.px]="width()"></p>',
      filePath,
    ),
    [],
  );
});

test("Angular lint requires readonly signal inputs, models, queries and outputs", async () => {
  const filePath = "ui/src/app.ts";
  const fields = `import { Component, input, model, output, viewChild } from "@angular/core";
@Component({ selector: "berth-app", templateUrl: "./app.html" })
export class App {
  enabled = input.required<boolean>();
  selected = model(false);
  heading = viewChild("heading");
  changed = output<void>();
}`;
  assert.deepEqual(await rulesFor(fields, filePath), [
    "@angular-eslint/prefer-signals",
    "@angular-eslint/prefer-signals",
    "@angular-eslint/prefer-signals",
    "@angular-eslint/prefer-output-readonly",
  ]);

  assert.deepEqual(
    await rulesFor(
      fields.replace(/^ {2}(\w+) =/gm, "  readonly $1 ="),
      filePath,
    ),
    [],
  );
});

test("UI TypeScript lint requires braces and one variable per declaration", async () => {
  assert.deepEqual(
    await rulesFor(
      "let left = 1, right = 2; if (left < right) right = 3;",
      "ui/src/example.ts",
      uiLint,
    ),
    ["one-var", "curly"],
  );
});

test("UI TypeScript lint rejects coercive comparisons except against null", async () => {
  const filePath = "ui/src/example.ts";
  assert.deepEqual(
    await rulesFor(
      'const matches = (value: unknown) => value == "on" || value != "off";',
      filePath,
      uiLint,
    ),
    ["eqeqeq", "eqeqeq"],
  );

  assert.deepEqual(
    await rulesFor(
      'const matches = (value: unknown) => value === "on" || value != null;',
      filePath,
      uiLint,
    ),
    [],
  );
});
