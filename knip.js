import ui from "./ui/knip.json" with { type: "json" };

/** Analyze both packages, including files reached through root scripts. */
export default {
  rules: {
    cycles: "error",
  },
  workspaces: {
    ".": {
      entry: [
        "src/application/**/index.ts",
        "src/managed-bucket/index.ts",
        "src/managed-d1/index.ts",
        "src/managed-d1/qualification.ts",
        "src/trial/{index,checkpoint-index,live-index}.ts",
        "scripts/*.ts",
        "tests/**/*.{ts,mjs}",
        "tools/*.mjs",
        "neon.ts",
      ],
      project: [
        "contracts/**/*.ts",
        "src/**/*.ts",
        "scripts/**/*.ts",
        "tests/**/*.{ts,mjs}",
        "tools/**/*.mjs",
      ],
      // OpenSSL and Gitleaks are provisioned externally. The workflow runs
      // Playwright from the independently installed UI package.
      ignoreBinaries: ["gitleaks", "openssl", "playwright"],
      // The Worker qualification guide imports Cloudflare from an operator
      // snippet. OCI's declarations need the node-fetch ambient types.
      ignoreDependencies: ["@alchemy.run/cloudflare", "@types/node-fetch"],
    },
    ui,
  },
};
