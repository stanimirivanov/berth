import { statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import ts from "typescript-ast";

/** Match imported Angular decorators without evaluating the module or its metadata. */
function angularClassRule(
  /** @type {string[]} */ decoratorNames,
  /** @type {(declaration: ts.ClassDeclaration, metadata: ts.Expression | undefined, filename: string) => { node: ts.Node, message: string } | undefined} */ inspect,
) {
  return {
    meta: { schema: [] },
    /** Inspect top-level classes decorated with the named Angular value imports. */
    create(/** @type {import("eslint").Rule.RuleContext} */ context) {
      return {
        /** Parse the source with the standalone TypeScript parser to check its structure. */
        Program() {
          const file = ts.createSourceFile(
            context.filename,
            context.sourceCode.text,
            ts.ScriptTarget.Latest,
            true,
          );
          const imports = new Set();
          const namespaces = new Set();
          for (const statement of file.statements) {
            if (
              !ts.isImportDeclaration(statement) ||
              !ts.isStringLiteral(statement.moduleSpecifier) ||
              statement.moduleSpecifier.text !== "@angular/core" ||
              statement.importClause?.isTypeOnly
            ) {
              continue;
            }
            const bindings = statement.importClause?.namedBindings;
            if (bindings && ts.isNamespaceImport(bindings)) {
              namespaces.add(bindings.name.text);
            } else if (bindings && ts.isNamedImports(bindings)) {
              for (const element of bindings.elements) {
                if (
                  !element.isTypeOnly &&
                  decoratorNames.includes(
                    (element.propertyName ?? element.name).text,
                  )
                ) {
                  imports.add(element.name.text);
                }
              }
            }
          }

          for (const statement of file.statements) {
            if (!ts.isClassDeclaration(statement)) {
              continue;
            }
            for (const decorator of ts.getDecorators(statement) ?? []) {
              const call = decorator.expression;
              if (!ts.isCallExpression(call)) {
                continue;
              }
              const callee = call.expression;
              const matches =
                (ts.isIdentifier(callee) && imports.has(callee.text)) ||
                (ts.isPropertyAccessExpression(callee) &&
                  ts.isIdentifier(callee.expression) &&
                  namespaces.has(callee.expression.text) &&
                  decoratorNames.includes(callee.name.text));
              if (!matches) {
                continue;
              }
              const issue = inspect(
                statement,
                call.arguments[0],
                context.filename,
              );
              if (issue) {
                const { line, character } = file.getLineAndCharacterOfPosition(
                  issue.node.getStart(file),
                );
                context.report({
                  loc: { line: line + 1, column: character },
                  message: issue.message,
                });
              }
            }
          }
        },
      };
    },
  };
}

/** Resolve literal metadata keys without executing computed names or object spreads. */
function metadataKey(/** @type {ts.ObjectLiteralElementLike} */ element) {
  if (!element.name) {
    return undefined;
  }
  const key = ts.isComputedPropertyName(element.name)
    ? element.name.expression
    : element.name;
  if (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) {
    return key.text;
  }
  return !ts.isComputedPropertyName(element.name) && ts.isIdentifier(key)
    ? key.text
    : undefined;
}

/** Require one inspectable template path and leave component CSS to the static build. */
function hasExpectedMetadata(
  /** @type {ts.Expression | undefined} */ metadata,
  /** @type {string} */ name,
) {
  if (!metadata || !ts.isObjectLiteralExpression(metadata)) {
    return false;
  }
  let template = false;
  for (const element of metadata.properties) {
    const key = metadataKey(element);
    if (!key || /^(template|styles|styleUrl|styleUrls)$/.test(key)) {
      return false;
    }
    if (key === "templateUrl") {
      if (
        template ||
        !ts.isPropertyAssignment(element) ||
        !ts.isStringLiteralLike(element.initializer) ||
        element.initializer.text !== `./${name}.html`
      ) {
        return false;
      }
      template = true;
    }
  }
  return template;
}

/** Keep matching component TypeScript, HTML and CSS files together. */
export const componentFiles = angularClassRule(
  ["Component"],
  (declaration, metadata, filename) => {
    const name = basename(filename, ".ts");
    const expectedName = declaration.name?.text
      .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase();
    const hasSiblings = ["html", "css"].every((extension) =>
      statSync(resolve(dirname(filename), `${name}.${extension}`), {
        throwIfNoEntry: false,
      })?.isFile(),
    );
    if (
      !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) ||
      name !== expectedName ||
      !hasExpectedMetadata(metadata, name) ||
      !hasSiblings
    ) {
      return {
        node: declaration,
        message:
          "Use matching kebab-case component basenames and a literal relative templateUrl for the sibling HTML. Keep the sibling CSS in the static build and omit template, styles, styleUrl and styleUrls metadata.",
      };
    }
  },
);

/** Place fields before executable members in Angular components and directives. */
export const memberOrder = angularClassRule(
  ["Component", "Directive"],
  (declaration) => {
    let sawMethod = false;
    for (const member of declaration.members) {
      if (ts.isMethodDeclaration(member) || ts.isAccessor(member)) {
        sawMethod = true;
      } else if (sawMethod && ts.isPropertyDeclaration(member)) {
        return {
          node: member,
          message: "Move component and directive fields before class methods.",
        };
      }
    }
  },
);
