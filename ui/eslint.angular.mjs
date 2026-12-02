import angular from "@angular-eslint/eslint-plugin";
import template from "@angular-eslint/eslint-plugin-template";
import templateParser from "@angular-eslint/template-parser";
import parser from "@babel/eslint-parser";
import { componentFiles, memberOrder } from "../tools/angular-layout.mjs";

const cssVariableNamespace = {
  name: "@angular/platform-browser",
  importNames: ["provideCssVarNamespacing"],
  message:
    "Build-time CSP hashes require Angular's default CSS variable namespace.",
};

export default [
  {
    files: ["ui/src/**/*.ts"],
    languageOptions: {
      parser,
      parserOptions: {
        requireConfigFile: false,
        babelOptions: {
          babelrc: false,
          configFile: false,
          parserOpts: { plugins: ["typescript", "decorators"] },
        },
      },
    },
    plugins: {
      "@angular-eslint": angular,
      berth: {
        rules: {
          "component-files": componentFiles,
          "member-order": memberOrder,
        },
      },
    },
    rules: {
      "berth/component-files": "error",
      "berth/member-order": "error",
      "no-restricted-imports": ["error", { paths: [cssVariableNamespace] }],
      "@angular-eslint/use-component-selector": "error",
      "@angular-eslint/component-selector": [
        "error",
        { type: "element", prefix: "berth", style: "kebab-case" },
      ],
      "@angular-eslint/directive-selector": [
        "error",
        { type: "attribute", prefix: "berth", style: "camelCase" },
      ],
      "@angular-eslint/prefer-inject": "error",
      "@angular-eslint/inject-at-top": "error",
      "@angular-eslint/prefer-standalone": "error",
      "@angular-eslint/prefer-on-push-component-change-detection": "error",
      "@angular-eslint/prefer-host-metadata-property": "error",
      "@angular-eslint/prefer-signals": "error",
      "@angular-eslint/prefer-output-readonly": "error",
      "@angular-eslint/relative-url-prefix": "error",
      "@angular-eslint/use-lifecycle-interface": "error",
      "@angular-eslint/no-async-lifecycle-method": "error",
    },
  },
  {
    files: ["ui/src/**/*.ts"],
    ignores: ["ui/src/main.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            cssVariableNamespace,
            {
              name: "@angular/platform-browser",
              importNames: ["bootstrapApplication"],
              message: "Bootstrap the browser application in ui/src/main.ts.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["ui/src/**/*.html"],
    languageOptions: { parser: templateParser },
    plugins: { "@angular-eslint/template": template },
    rules: {
      "@angular-eslint/template/no-any": "error",
      "@angular-eslint/template/prefer-class-binding": "error",
      "@angular-eslint/template/prefer-control-flow": "error",
      "@angular-eslint/template/prefer-style-binding": "error",
      "@angular-eslint/template/eqeqeq": "error",
    },
  },
];
