import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript-ast";

/** Closed runtime owners; adding a module requires an explicit policy review. */
const runtimePackages = {
  "src/http/empty-control.ts": [],
  "src/http/bounded-json.ts": [],
  "src/application/d1/contract.ts": [],
  "src/application/d1/lifecycle.ts": [],
  "src/application/d1/scheduled.ts": ["node:crypto"],
  "src/application/d1/validation.ts": [],
  "src/storage/postgres/d1-lifecycle.ts": ["pg"],
  "src/providers/cloudflare/d1-management.ts": ["node:https", "node:stream"],
  "src/managed-d1/host.ts": [],
  "src/managed-d1/index.ts": ["node:http", "node:stream", "pg"],
  "src/managed-d1/qualification.ts": ["node:crypto", "pg"],
  "src/application/bucket-name-refresh/contract.ts": [],
  "src/application/bucket-name-refresh/refresh.ts": [],
  "src/application/bucket-name-refresh/replies.ts": [],
  "src/storage/postgres/bucket-name-refresh.ts": [],
  "src/application/bucket-provisioning/contract.ts": [],
  "src/application/bucket-provisioning/provisioning.ts": ["node:crypto"],
  "src/application/bucket-provisioning/scheduled.ts": ["node:crypto"],
  "src/application/bucket-provisioning/retry.ts": [],
  "src/application/bucket-provisioning/verification.ts": [],
  "src/application/bucket-provisioning/teardown.ts": [],
  "src/application/bucket-provisioning/owner-teardown-evidence.ts": [],
  "src/storage/postgres/bucket-provisioning.ts": [],
  "src/storage/postgres/bucket-retry.ts": [],
  "src/storage/postgres/bucket-verification.ts": [],
  "src/storage/postgres/bucket-teardown.ts": [],
  "src/storage/postgres/managed-bucket-database.ts": [],
  "src/storage/postgres/setup-target.ts": [],
  "src/storage/postgres/setup-oci-verification.ts": [],
  "src/managed-bucket/bindings.ts": [],
  "src/managed-bucket/evidence.ts": [],
  "src/managed-bucket/host.ts": [],
  "src/managed-bucket/index.ts": [],
  "src/managed-bucket/owner-intake.ts": [],
  "src/managed-bucket/setup-target.ts": ["node:crypto"],
  "src/application/bucket-review/api.ts": ["node:crypto"],
  "src/application/bucket-review/contract.ts": [],
  "src/application/bucket-review/review.ts": [],
  "src/application/oci-storage/api.ts": ["node:crypto"],
  "src/application/oci-storage/contract.ts": [],
  "src/application/oci-storage/index.ts": [],
  "src/providers/oci/storage-evidence.ts": ["node:crypto", "oci-common"],
  "src/providers/oci/monthly-usage-report.ts": [],
  "src/storage/postgres/oci-storage.ts": [],
  "src/application/retry/contract.ts": ["effect"],
  "src/application/retry/continuation.ts": ["effect"],
  "src/application/retry/api.ts": ["node:crypto"],
  "src/application/retry/index.ts": [],
  "src/application/retry/runtime.ts": ["node:crypto", "oci-common"],
  "src/application/retry/reconciliation.ts": ["node:crypto"],
  "src/application/retry/observation.ts": [],
  "src/providers/oci/retry-observation.ts": ["effect"],
  "src/providers/oci/bucket-evidence.ts": ["effect"],
  "src/application/history/contract.ts": ["effect"],
  "src/application/inventory/contract.ts": [],
  "src/application/inventory/api.ts": ["node:crypto"],
  "src/application/inventory/index.ts": [],
  "src/application/retained-trial-ledger/sql.ts": [],
  "src/application/retained-trial-ledger/history.ts": [],
  "src/application/retained-trial-ledger/hosted-postgres.ts": ["pg"],
  "src/application/retained-trial-ledger/inventory.ts": [],
  "src/application/retained-trial-ledger/retry.ts": [],
  "src/application/history/api.ts": ["node:crypto"],
  "src/application/history/runtime.ts": [],
  "src/application/history/index.ts": [],
  "src/trial/admission-request.ts": [],
  "src/trial/live-admission.ts": ["node:crypto"],
  "src/providers/oci/readiness.ts": ["oci-common"],
  "src/storage/postgres/runtime-access.ts": [],
  "src/trial/live-index.ts": [],
  "src/trial/live-environment.ts": ["node:crypto"],
  "src/trial/live-hosted.ts": ["node:crypto"],
  "src/trial/live-runtime.ts": ["node:crypto", "oci-common", "pg"],
  "src/providers/oci/usage.ts": ["oci-common"],
  "src/trial/warnings.ts": [],
  "src/trial/executor-api.ts": [],
  "src/trial/executor-hosted.ts": ["node:crypto", "pg"],
  "src/trial/executor-synthetic.ts": [],
  "src/trial/schedule-envelope.ts": [],
  "src/trial/scheduled.ts": ["node:crypto"],
  "src/trial/executor.ts": ["node:crypto"],
  "src/trial/executor-decisions.ts": [],
  "src/trial/executor-store.ts": ["alchemy"],
  "src/trial/executor-resources.ts": ["alchemy", "effect"],
  "src/trial/api.ts": ["node:crypto"],
  "src/trial/preflight.ts": [],
  "src/providers/oci/trial-object.ts": ["node:crypto", "node:stream"],
  "src/providers/oci/bucket.ts": ["alchemy", "effect"],
  "src/providers/oci/client.ts": ["oci-common", "oci-objectstorage"],
  "src/providers/oci/response-receipt.ts": [],
  "src/providers/oci/bucket-name-refresh.ts": ["oci-common"],
  "src/providers/oci/managed-teardown.ts": [],
  "src/providers/oci/managed-bucket.ts": [],
  "src/providers/oci/managed-request.ts": [],
  "src/trial/ledger.ts": [],
  "src/trial/checkpoint-index.ts": ["node:crypto", "pg"],
  "src/trial/checkpoint-handler.ts": ["node:crypto"],
  "src/trial/checkpoint-run.ts": ["node:crypto", "effect"],
  "src/trial/fenced-lifecycle.ts": ["alchemy", "effect"],
  "src/trial/fenced-state.ts": ["alchemy", "effect"],
  "src/trial/state-probe.ts": ["node:crypto", "alchemy", "effect"],
  "src/trial/runtime-probe.ts": ["node:crypto", "node:timers/promises"],
  "src/trial/deployment.ts": [],
  "src/trial/synthetic-lifecycle.ts": ["alchemy", "effect"],
  "src/trial/index.ts": [
    "node:crypto",
    "oci-common",
    "oci-objectstorage",
    "pg",
  ],
};

/** Application imports are explicit, including type-only dependencies across its capability interfaces. */
const applicationImports = /** @type {Record<string, readonly string[]>} */ ({
  "src/application/d1/lifecycle.ts": [
    "src/application/d1/contract.ts",
    "src/application/d1/validation.ts",
  ],
  "src/application/d1/scheduled.ts": [
    "src/application/d1/validation.ts",
    "src/http/bounded-json.ts",
  ],
  "src/managed-d1/host.ts": [
    "src/application/d1/contract.ts",
    "src/application/d1/lifecycle.ts",
    "src/application/d1/scheduled.ts",
    "src/storage/postgres/d1-lifecycle.ts",
  ],
  "src/managed-d1/index.ts": [
    "src/application/d1/validation.ts",
    "src/managed-d1/host.ts",
    "src/providers/cloudflare/d1-management.ts",
  ],
  "src/managed-d1/qualification.ts": [
    "src/application/d1/contract.ts",
    "src/application/d1/lifecycle.ts",
    "src/application/d1/scheduled.ts",
    "src/application/d1/validation.ts",
    "src/application/retained-trial-ledger/hosted-postgres.ts",
    "src/storage/postgres/d1-lifecycle.ts",
  ],
  "src/storage/postgres/d1-lifecycle.ts": [
    "src/application/d1/contract.ts",
    "src/application/d1/validation.ts",
  ],
  "src/providers/cloudflare/d1-management.ts": [
    "src/application/d1/contract.ts",
    "src/application/d1/validation.ts",
    "src/http/bounded-json.ts",
  ],
  "src/managed-bucket/index.ts": ["src/managed-bucket/host.ts"],
  "src/managed-bucket/host.ts": [
    "contracts/bucket-name-refresh.ts",
    "contracts/bucket-review-path.ts",
    "contracts/bucket-teardown.ts",
    "contracts/setup-oci-verification.ts",
    "contracts/setup-readiness.ts",
    "contracts/setup-target.ts",
    "src/application/bucket-name-refresh/refresh.ts",
    "src/application/bucket-provisioning/provisioning.ts",
    "src/application/bucket-provisioning/retry.ts",
    "src/application/bucket-provisioning/scheduled.ts",
    "src/application/bucket-provisioning/verification.ts",
    "src/application/bucket-review/api.ts",
    "src/application/history/api.ts",
    "src/application/inventory/api.ts",
    "src/application/retained-trial-ledger/hosted-postgres.ts",
    "src/application/retry/api.ts",
    "src/managed-bucket/bindings.ts",
    "src/managed-bucket/evidence.ts",
    "src/managed-bucket/setup-target.ts",
    "src/providers/oci/bucket-name-refresh.ts",
    "src/providers/oci/client.ts",
    "src/providers/oci/managed-bucket.ts",
    "src/providers/oci/managed-teardown.ts",
    "src/providers/oci/storage-evidence.ts",
    "src/storage/postgres/bucket-provisioning.ts",
    "src/storage/postgres/managed-bucket-database.ts",
    "src/storage/postgres/setup-oci-verification.ts",
    "src/storage/postgres/setup-target.ts",
  ],
  "src/managed-bucket/setup-target.ts": [
    "contracts/setup-oci-verification.ts",
    "contracts/setup-readiness.ts",
    "contracts/setup-target.ts",
    "src/http/bounded-json.ts",
  ],
  "src/storage/postgres/setup-oci-verification.ts": [
    "contracts/setup-oci-verification.ts",
    "src/storage/postgres/managed-bucket-database.ts",
  ],
  "src/storage/postgres/setup-target.ts": [
    "contracts/setup-readiness.ts",
    "contracts/setup-target.ts",
    "src/storage/postgres/managed-bucket-database.ts",
  ],
  "src/managed-bucket/bindings.ts": [
    "src/application/bucket-provisioning/contract.ts",
    "src/application/oci-storage/contract.ts",
  ],
  "src/managed-bucket/evidence.ts": [
    "contracts/oci-storage.ts",
    "src/application/bucket-name-refresh/contract.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/application/bucket-review/contract.ts",
  ],
  "src/managed-bucket/owner-intake.ts": [
    "src/application/retained-trial-ledger/hosted-postgres.ts",
    "src/managed-bucket/bindings.ts",
    "src/storage/postgres/bucket-provisioning.ts",
    "src/storage/postgres/managed-bucket-database.ts",
  ],
  "src/storage/postgres/managed-bucket-database.ts": [
    "src/application/retained-trial-ledger/hosted-postgres.ts",
    "src/storage/postgres/bucket-retry.ts",
  ],
  "src/providers/oci/bucket-name-refresh.ts": [
    "src/application/bucket-name-refresh/contract.ts",
    "src/http/bounded-json.ts",
    "src/providers/oci/client.ts",
    "src/providers/oci/response-receipt.ts",
  ],
  "src/providers/oci/client.ts": ["src/providers/oci/response-receipt.ts"],
  "src/providers/oci/managed-bucket.ts": [
    "contracts/bucket-teardown.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/providers/oci/bucket-evidence.ts",
    "src/providers/oci/client.ts",
    "src/providers/oci/managed-request.ts",
  ],
  "src/providers/oci/managed-request.ts": [
    "contracts/bucket-review-path.ts",
    "contracts/history-fields.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/providers/oci/client.ts",
  ],
  "src/application/bucket-name-refresh/contract.ts": [
    "contracts/bucket-name-refresh.ts",
    "src/application/bucket-review/contract.ts",
    "src/application/oci-storage/contract.ts",
  ],
  "src/application/bucket-name-refresh/refresh.ts": [
    "contracts/bucket-review-path.ts",
    "src/application/bucket-name-refresh/contract.ts",
    "src/application/bucket-name-refresh/replies.ts",
    "src/application/bucket-review/review.ts",
    "src/application/oci-storage/contract.ts",
    "src/http/bounded-json.ts",
  ],
  "src/application/bucket-name-refresh/replies.ts": [
    "contracts/bucket-review-path.ts",
    "src/application/bucket-name-refresh/contract.ts",
  ],
  "src/storage/postgres/bucket-name-refresh.ts": [
    "contracts/oci-storage.ts",
    "src/application/bucket-name-refresh/contract.ts",
    "src/application/bucket-review/contract.ts",
    "src/storage/postgres/bucket-retry.ts",
  ],
  "src/application/bucket-provisioning/contract.ts": [
    "contracts/bucket-review.ts",
    "contracts/inventory.ts",
    "contracts/oci-bucket-identity.ts",
    "src/application/bucket-review/contract.ts",
    "src/application/history/contract.ts",
    "src/application/inventory/contract.ts",
    "src/application/retry/continuation.ts",
    "src/application/retry/contract.ts",
    "src/application/bucket-provisioning/teardown.ts",
  ],
  "src/application/bucket-provisioning/provisioning.ts": [
    "contracts/bucket-review.ts",
    "contracts/oci-storage.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/application/bucket-review/contract.ts",
    "src/application/bucket-review/review.ts",
    "src/application/oci-storage/contract.ts",
  ],
  "src/application/bucket-provisioning/scheduled.ts": [
    "src/application/bucket-name-refresh/contract.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/application/bucket-provisioning/teardown.ts",
    "src/http/bounded-json.ts",
  ],
  "src/application/bucket-provisioning/retry.ts": [
    "src/application/bucket-provisioning/contract.ts",
    "src/application/retry/contract.ts",
    "src/http/bounded-json.ts",
  ],
  "src/application/bucket-provisioning/verification.ts": [
    "contracts/history-fields.ts",
    "contracts/inventory.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/http/bounded-json.ts",
  ],
  "src/application/bucket-provisioning/owner-teardown-evidence.ts": [
    "contracts/bucket-review-path.ts",
    "contracts/bucket-teardown.ts",
    "contracts/history-fields.ts",
    "contracts/inventory.ts",
    "contracts/oci-bucket-identity.ts",
    "src/application/bucket-provisioning/contract.ts",
  ],
  "src/application/bucket-provisioning/teardown.ts": [
    "src/application/bucket-provisioning/owner-teardown-evidence.ts",
    "contracts/bucket-review.ts",
    "contracts/bucket-teardown.ts",
    "contracts/history-fields.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/http/bounded-json.ts",
  ],
  "src/storage/postgres/bucket-teardown.ts": [
    "contracts/bucket-review.ts",
    "contracts/bucket-teardown.ts",
    "contracts/history-fields.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/application/bucket-provisioning/teardown.ts",
    "src/application/history/contract.ts",
    "src/storage/postgres/bucket-retry.ts",
  ],
  "src/providers/oci/managed-teardown.ts": [
    "src/application/bucket-provisioning/owner-teardown-evidence.ts",
    "contracts/bucket-review-path.ts",
    "contracts/bucket-teardown.ts",
    "contracts/oci-bucket-identity.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/application/bucket-provisioning/teardown.ts",
    "src/providers/oci/client.ts",
    "src/providers/oci/managed-request.ts",
  ],
  "src/storage/postgres/bucket-verification.ts": [
    "contracts/inventory.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/storage/postgres/bucket-retry.ts",
  ],
  "src/storage/postgres/bucket-provisioning.ts": [
    "src/application/bucket-provisioning/owner-teardown-evidence.ts",
    "contracts/bucket-review.ts",
    "contracts/bucket-teardown.ts",
    "contracts/history-fields.ts",
    "contracts/inventory.ts",
    "contracts/oci-storage.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/application/bucket-review/contract.ts",
    "src/application/history/contract.ts",
    "src/http/bounded-json.ts",
    "src/storage/postgres/bucket-name-refresh.ts",
    "src/storage/postgres/bucket-retry.ts",
    "src/storage/postgres/bucket-teardown.ts",
    "src/storage/postgres/bucket-verification.ts",
  ],
  "src/storage/postgres/bucket-retry.ts": [
    "contracts/bucket-review.ts",
    "src/application/bucket-provisioning/contract.ts",
    "src/application/retry/contract.ts",
  ],
  "src/application/bucket-review/api.ts": [
    "contracts/bucket-name-refresh.ts",
    "contracts/bucket-review-path.ts",
    "contracts/bucket-review.ts",
    "contracts/bucket-teardown.ts",
    "contracts/history-fields.ts",
    "contracts/inventory.ts",
    "src/http/bounded-json.ts",
  ],
  "src/application/bucket-review/contract.ts": [
    "contracts/bucket-review.ts",
    "contracts/inventory.ts",
    "contracts/oci-storage.ts",
    "src/application/oci-storage/contract.ts",
  ],
  "src/application/bucket-review/review.ts": [
    "contracts/bucket-review-path.ts",
    "contracts/bucket-review.ts",
    "contracts/oci-storage.ts",
    "src/application/bucket-review/contract.ts",
    "src/application/oci-storage/contract.ts",
  ],
  "src/application/oci-storage/index.ts": [
    "src/application/oci-storage/api.ts",
    "src/application/oci-storage/contract.ts",
    "src/providers/oci/storage-evidence.ts",
    "src/storage/postgres/oci-storage.ts",
  ],
  "src/application/oci-storage/contract.ts": ["contracts/oci-storage.ts"],
  "src/application/oci-storage/api.ts": [
    "contracts/oci-storage.ts",
    "src/application/oci-storage/contract.ts",
    "src/http/bounded-json.ts",
  ],
  "src/providers/oci/storage-evidence.ts": [
    "src/providers/oci/monthly-usage-report.ts",
    "src/providers/oci/response-receipt.ts",
    "src/application/oci-storage/contract.ts",
    "src/http/bounded-json.ts",
  ],
  "src/providers/oci/monthly-usage-report.ts": [
    "src/application/oci-storage/contract.ts",
  ],
  "src/storage/postgres/oci-storage.ts": [
    "contracts/oci-storage.ts",
    "src/application/oci-storage/contract.ts",
    "src/application/retained-trial-ledger/hosted-postgres.ts",
  ],
  "src/application/retry/index.ts": [
    "src/application/retry/api.ts",
    "src/application/retry/runtime.ts",
  ],
  "src/application/retry/api.ts": [
    "src/application/retry/continuation.ts",
    "src/http/empty-control.ts",
    "src/application/retry/contract.ts",
  ],
  "src/application/retry/continuation.ts": [
    "contracts/bucket-review-path.ts",
    "contracts/oci-storage.ts",
    "contracts/retry-timing.ts",
    "src/application/retry/contract.ts",
  ],
  "src/application/retry/contract.ts": [
    "contracts/retry-timing.ts",
    "src/application/retry/observation.ts",
  ],
  "src/providers/oci/bucket-evidence.ts": ["contracts/oci-bucket-identity.ts"],
  "src/providers/oci/retry-observation.ts": [
    "src/application/retry/observation.ts",
    "src/providers/oci/bucket-evidence.ts",
  ],
  "src/application/retry/runtime.ts": [
    "src/application/retry/continuation.ts",
    "src/application/retry/contract.ts",
    "src/application/retry/reconciliation.ts",
    "src/application/retry/observation.ts",
    "src/providers/oci/retry-observation.ts",
    "src/application/retained-trial-ledger/retry.ts",
  ],
  "src/application/retry/reconciliation.ts": [
    "src/application/retry/contract.ts",
    "src/application/retry/observation.ts",
  ],
  "src/application/history/index.ts": [
    "src/application/history/api.ts",
    "src/application/history/runtime.ts",
  ],
  "src/application/history/api.ts": ["src/application/history/contract.ts"],
  "src/application/history/contract.ts": ["contracts/history-fields.ts"],
  "src/application/history/runtime.ts": [
    "src/application/history/contract.ts",
    "src/application/retained-trial-ledger/history.ts",
  ],
  "src/application/inventory/api.ts": ["src/application/inventory/contract.ts"],
  "src/application/inventory/contract.ts": ["contracts/inventory.ts"],
  "src/application/inventory/index.ts": [
    "src/application/inventory/api.ts",
    "src/application/retained-trial-ledger/inventory.ts",
  ],
  "src/application/retained-trial-ledger/history.ts": [
    "src/application/history/contract.ts",
    "src/application/retained-trial-ledger/sql.ts",
    "src/application/retained-trial-ledger/hosted-postgres.ts",
  ],
  "src/application/retained-trial-ledger/inventory.ts": [
    "src/application/inventory/contract.ts",
    "src/application/retained-trial-ledger/sql.ts",
    "src/application/retained-trial-ledger/hosted-postgres.ts",
  ],
  "src/application/retained-trial-ledger/retry.ts": [
    "src/application/retry/continuation.ts",
    "src/application/retry/contract.ts",
    "src/application/retained-trial-ledger/sql.ts",
    "src/application/retained-trial-ledger/hosted-postgres.ts",
  ],
});

/** Reject private indexed paths before reading content; this is not a secret scanner.
 * @param {string} name
 */
export function privatePath(name) {
  return name
    .split("/")
    .some(
      (part) =>
        /^(?:private-|\.oci$|\.neon$|\.alchemy$)|\.(?:pem|key|p12|pfx)$/i.test(
          part,
        ) ||
        (/^\.env(?:\.|$)/i.test(part) && part !== ".env.example") ||
        /^(?:oci-admin|oci-trial|neon-runtime)\.json$/i.test(part),
    );
}

const wireDependencies = /** @type {Record<string, readonly string[]>} */ ({
  "contracts/bucket-name-refresh.ts": ["contracts/history-fields.js"],
  "contracts/bucket-review-path.ts": [],
  "contracts/bucket-review.ts": [
    "contracts/bucket-review-path.js",
    "contracts/history-fields.js",
    "contracts/inventory.js",
    "contracts/oci-storage.js",
  ],
  "contracts/history-fields.ts": [],
  "contracts/inventory.ts": ["contracts/history-fields.js"],
  "contracts/oci-storage.ts": [],
  "contracts/retry-timing.ts": ["contracts/history-fields.js"],
  "contracts/setup-target.ts": [],
  "contracts/setup-oci-verification.ts": ["contracts/setup-target.js"],
  "contracts/setup-readiness.ts": ["contracts/setup-target.js"],
  "ui/contracts/d1-fixture.ts": [
    "contracts/history-fields.js",
    "ui/contracts/history-fields.js",
  ],
});
const wireReexports = /** @type {Record<string, string>} */ ({
  "ui/contracts/bucket-name-refresh.ts": "contracts/bucket-name-refresh.js",
  "ui/contracts/bucket-review-path.ts": "contracts/bucket-review-path.js",
  "ui/contracts/bucket-review.ts": "contracts/bucket-review.js",
  "ui/contracts/bucket-teardown.ts": "contracts/bucket-teardown.js",
  "ui/contracts/history-fields.ts": "contracts/history-fields.js",
  "ui/contracts/inventory.ts": "contracts/inventory.js",
  "ui/contracts/oci-storage.ts": "contracts/oci-storage.js",
});
const webSource =
  /^(?:ui\/(?:src|edge|functions|contracts|tests\/fixture-pages)\/|contracts\/(?:bucket-name-refresh|bucket-review(?:-path)?|bucket-teardown|history-fields|inventory|oci-(?:bucket-identity|storage)|retry-timing|setup-(?:target|readiness|oci-verification))\.ts$)/;
const serverSource =
  /^(?:(?:src|scripts|tools|ui\/(?:edge|functions|tests\/fixture-pages))(?:\/|$)|neon(?:\.[jt]s)?$)/;
const declarationFile = /\.d\.[cm]?ts$/;
const angularFeaturePath = /^ui\/src\/(?<owner>[^/]+)\/(?<module>.+)$/;
const angularPrivateLayer =
  /(?:^(?:state|data-access)\/|(?:^|\/|-)(?:store|data-access|reader)(?:\.d)?(?:\.(?:[cm]?[jt]s|tsx|jsx))?$)/;
const d1FixturePages = "ui/tests/fixture-pages/d1-fixture.ts";
const d1FixtureHarness = "ui/tests/local/d1-hosting.ts";
const d1FixturePageImports = new Set([
  "src/http/bounded-json.js",
  "ui/contracts/d1-fixture.js",
  "ui/edge/read-proxy.js",
]);
const bucketReviewFixture = "scripts/bucket-review-fixtures.ts";
const bucketReviewFixtureImports = [
  "contracts/bucket-review-path.ts",
  "contracts/bucket-review.ts",
  "contracts/bucket-teardown.ts",
  "contracts/inventory.ts",
  "contracts/oci-storage.ts",
  "src/application/bucket-review/api.ts",
  "src/application/bucket-review/contract.ts",
  "src/application/bucket-review/review.ts",
  "src/application/history/api.ts",
  "src/application/history/contract.ts",
  "src/application/inventory/api.ts",
  "src/application/inventory/contract.ts",
];
const hostingUsageContract = "ui/src/infrastructure/hosting-usage-contract.ts";
const managedOwnerCommand = "scripts/managed-bucket-owner-receipt.ts";
const managedOwnerIntake = "src/managed-bucket/owner-intake.ts";
const angularCompositionRoots = new Set(["ui/src/app.ts", "ui/src/main.ts"]);

/** Identify ESM forwarding and direct exports of private imports.
 * @param {ts.SourceFile} source
 * @param {ts.Node} node
 */
function exportsAngularDependency(source, node) {
  if (ts.isExportDeclaration(node)) return true;
  if (ts.isImportTypeNode(node) || ts.isCallExpression(node)) {
    const parent = node.parent;
    if (ts.isExportAssignment(parent)) return true;
    const declaration = ts.isVariableDeclaration(parent)
      ? parent.parent.parent
      : parent;
    return (
      (ts.isVariableStatement(declaration) ||
        ts.isTypeAliasDeclaration(declaration)) &&
      !!ts
        .getModifiers(declaration)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    );
  }
  if (!ts.isImportDeclaration(node) || !node.importClause) return false;

  const { name, namedBindings } = node.importClause;
  const names = new Set(name ? [name.text] : []);
  if (namedBindings) {
    if (ts.isNamespaceImport(namedBindings)) names.add(namedBindings.name.text);
    else
      for (const binding of namedBindings.elements)
        names.add(binding.name.text);
  }

  return source.statements.some((statement) => {
    if (
      ts.isExportAssignment(statement) &&
      ts.isIdentifier(statement.expression)
    )
      return names.has(statement.expression.text);
    if (
      ts.isVariableStatement(statement) &&
      ts
        .getModifiers(statement)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    )
      return statement.declarationList.declarations.some(
        ({ initializer }) =>
          initializer &&
          ts.isIdentifier(initializer) &&
          names.has(initializer.text),
      );
    if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    )
      return statement.exportClause.elements.some((binding) =>
        names.has((binding.propertyName ?? binding.name).text),
      );
    return false;
  });
}

/** Browser TypeScript erases empty named bindings and bindings with only inline types.
 * @param {ts.Node | undefined} bindings
 */
function webTypeOnlyBindings(bindings) {
  return (
    !!bindings &&
    (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

/** Check owned source text without executing it. Erased type references still obey boundaries.
 * Documentation proves attached prose, not its accuracy; aliasing and runtime effects need review.
 * @param {Record<string,string>} files
 * @param {{requireTsExtensions?: boolean}} [options] Enforce source spelling for a repository scan.
 * @returns {{file:string,line:number,rule:string,message:string}[]}
 */
export function analyze(files, { requireTsExtensions = false } = {}) {
  /** @type {{file:string,line:number,rule:string,message:string}[]} */
  const errors = [];
  /** @type {Map<string,string[]>} */
  const graph = new Map();
  /** @type {ts.ModuleResolutionHost} */
  const webTypeResolutionHost = {
    fileExists: (name) => Object.hasOwn(files, name),
    readFile: (name) => files[name],
  };
  /** @type {ts.ModuleResolutionHost} */
  const webResolutionHost = {
    ...webTypeResolutionHost,
    fileExists: (name) =>
      Object.hasOwn(files, name) && !declarationFile.test(name),
  };
  for (const [file, text] of Object.entries(files)) {
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    if (
      !source.isDeclarationFile &&
      ts
        .transpileModule(text, {
          fileName: file,
          reportDiagnostics: true,
          compilerOptions: {
            target: ts.ScriptTarget.ESNext,
            module: ts.ModuleKind.ESNext,
          },
        })
        .diagnostics?.some((d) => d.category === ts.DiagnosticCategory.Error)
    ) {
      errors.push({
        file,
        line: 1,
        rule: "syntax",
        message:
          "Source could not be parsed by the pinned sensor; fix syntax or review parser compatibility.",
      });
      continue;
    }
    const document =
      file.startsWith("src/") ||
      file.startsWith("tools/") ||
      file === "neon.ts";
    const production =
      file.startsWith("src/") ||
      file.startsWith("scripts/") ||
      file === "neon.ts";
    const browser = file.startsWith("ui/src/");
    const feature = angularFeaturePath.exec(file)?.groups;
    const featureModule = feature?.module ?? "";
    const web = webSource.test(file);
    const browserTypeScript = browser && /\.(?:[cm]?ts|tsx)$/.test(file);
    const checkImportSpelling =
      requireTsExtensions &&
      file.endsWith(".ts") &&
      (production || file.startsWith("tests/"));
    /** Report a location and fixed corrective message, never source contents.
     * @param {ts.Node} node @param {string} rule @param {string} message
     */
    const fail = (node, rule, message) =>
      errors.push({
        file,
        line:
          source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        rule,
        message,
      });
    if (file.startsWith("src/") && !(file in runtimePackages))
      fail(
        source,
        "architecture",
        "Register the new runtime owner and its allowed imports with tests.",
      );
    graph.set(file, []);

    /** Resolve reviewed module forms; unsupported dynamic targets fail closed.
     * @param {ts.Node} node @param {ts.Node|undefined} target @param {boolean} typeOnly
     */
    function dependency(node, target, typeOnly) {
      if (file === hostingUsageContract) {
        fail(
          node,
          "architecture",
          "Shared wire contracts must remain dependency-free.",
        );
        return;
      }
      if (!target || !ts.isStringLiteralLike(target)) {
        if (production || web)
          fail(
            node,
            "architecture",
            "Use a literal ESM import; dynamic targets cannot be checked.",
          );
        return;
      }
      const name = target.text;
      const relative = name.startsWith(".");
      const localPath = relative
        ? path.posix.join(path.posix.dirname(file), name.replaceAll("\\", "/"))
        : null;
      if (
        file === d1FixturePages &&
        (localPath === null || !d1FixturePageImports.has(localPath))
      ) {
        fail(
          node,
          "architecture",
          "D1 fixture Pages may import only its reviewed wire and proxy helpers.",
        );
        return;
      }
      if (
        localPath?.replace(/(?:\.[cm]?[jt]s)?$/, ".ts") === d1FixturePages &&
        file !== d1FixtureHarness
      ) {
        fail(
          node,
          "architecture",
          "Only the local D1 journey harness may import the fixture Pages handler.",
        );
        return;
      }
      const allowed = wireDependencies[file];
      if (allowed && (!localPath || !allowed.includes(localPath))) {
        fail(
          node,
          "architecture",
          "Shared wire contracts can only import their reviewed neutral dependencies.",
        );
        return;
      }
      const reexport = wireReexports[file];
      if (reexport && (!ts.isExportDeclaration(node) || localPath !== reexport))
        fail(
          node,
          "architecture",
          "A UI contract bridge can only re-export its neutral wire contract.",
        );
      if (checkImportSpelling && relative && !name.endsWith(".ts"))
        fail(
          node,
          "import-extension",
          "Use the explicit .ts extension for local backend source imports.",
        );
      if (browser && localPath && serverSource.test(localPath))
        fail(
          node,
          "architecture",
          "Browser code must access server capabilities through the same-origin API.",
        );
      if (web && localPath) {
        const resolutionHost = typeOnly
          ? webTypeResolutionHost
          : webResolutionHost;
        const resolved = resolutionHost.fileExists(localPath)
          ? localPath
          : ts.resolveModuleName(
              name,
              file,
              {
                moduleResolution: ts.ModuleResolutionKind.Bundler,
                allowJs: true,
              },
              resolutionHost,
            ).resolvedModule?.resolvedFileName;
        if (browser) {
          const targetFeature = angularFeaturePath.exec(
            resolved ?? localPath,
          )?.groups;
          if (
            targetFeature?.module &&
            angularPrivateLayer.test(targetFeature.module)
          ) {
            if (featureModule.startsWith("components/"))
              fail(
                node,
                "ui-presentation",
                "Presentational components receive feature data through inputs and emit events through outputs.",
              );
            else if (
              (!angularPrivateLayer.test(featureModule) &&
                exportsAngularDependency(source, node)) ||
              (feature?.owner !== targetFeature.owner &&
                !angularCompositionRoots.has(file))
            )
              fail(
                node,
                "ui-feature",
                "Keep stores, readers and data access private to their feature and shell composition.",
              );
          }
        }
        if (
          resolved &&
          webSource.test(resolved) &&
          !typeOnly &&
          !source.isDeclarationFile
        )
          graph.get(file)?.push(resolved);
      }
      if (!production) return;
      if (relative) {
        const resolved = path.posix
          .join(path.posix.dirname(file), name)
          .replace(/\.js$/, ".ts");
        if (
          resolved === managedOwnerCommand ||
          (resolved === managedOwnerIntake && file !== managedOwnerCommand)
        ) {
          fail(
            node,
            "architecture",
            "Only the standalone managed bucket receipt command may import owner intake, and production modules cannot import that command.",
          );
          return;
        }
        if (!(resolved in files))
          fail(
            node,
            "architecture",
            "Resolve the import to an owned source module.",
          );
        if (
          file.startsWith("src/") &&
          !(
            applicationImports[file]?.includes(resolved) ||
            ([
              "src/storage/postgres/d1-lifecycle.ts",
              "src/application/d1/scheduled.ts",
            ].includes(file) &&
              resolved === "src/application/d1/lifecycle.ts" &&
              typeOnly) ||
            ([
              "src/trial/runtime-probe.ts",
              "src/trial/checkpoint-handler.ts",
            ].includes(file) &&
              [
                "src/http/empty-control.ts",
                "src/trial/schedule-envelope.ts",
              ].includes(resolved)) ||
            (file === "src/trial/scheduled.ts" &&
              resolved === "src/trial/schedule-envelope.ts") ||
            ([
              "src/trial/admission-request.ts",
              "src/trial/schedule-envelope.ts",
              "src/providers/oci/readiness.ts",
              "src/providers/oci/usage.ts",
              "src/providers/oci/client.ts",
            ].includes(file) &&
              resolved === "src/http/bounded-json.ts") ||
            (file === "src/providers/oci/usage.ts" &&
              resolved === "contracts/history-fields.ts") ||
            (file === "src/trial/live-admission.ts" &&
              [
                "src/trial/api.ts",
                "src/trial/executor-store.ts",
                "src/trial/ledger.ts",
                "src/trial/live-environment.ts",
                "src/trial/preflight.ts",
              ].includes(resolved)) ||
            (file === "src/trial/live-index.ts" &&
              [
                "src/trial/live-hosted.ts",
                "src/trial/live-runtime.ts",
              ].includes(resolved)) ||
            (file === "src/trial/live-environment.ts" &&
              resolved === "src/storage/postgres/runtime-access.ts") ||
            (file === "src/trial/live-hosted.ts" &&
              [
                "src/http/empty-control.ts",
                "src/trial/admission-request.ts",
                "src/trial/live-environment.ts",
                "src/trial/scheduled.ts",
              ].includes(resolved)) ||
            (file === "src/trial/live-runtime.ts" &&
              [
                "src/trial/admission-request.ts",
                "src/trial/live-environment.ts",
                "src/trial/live-admission.ts",
                "src/providers/oci/readiness.ts",
                "src/trial/live-hosted.ts",
                "src/storage/postgres/runtime-access.ts",
                "src/trial/executor.ts",
                "src/trial/executor-store.ts",
                "src/trial/ledger.ts",
                "src/trial/warnings.ts",
                "src/trial/preflight.ts",
                "src/providers/oci/client.ts",
                "src/providers/oci/usage.ts",
              ].includes(resolved)) ||
            (file === "src/trial/warnings.ts" &&
              ["src/trial/ledger.ts", "src/providers/oci/usage.ts"].includes(
                resolved,
              )) ||
            (file === "src/trial/executor-api.ts" &&
              [
                "src/trial/api.ts",
                "src/trial/warnings.ts",
                "src/trial/ledger.ts",
                "src/trial/executor-store.ts",
              ].includes(resolved)) ||
            (file === "src/trial/executor-hosted.ts" &&
              [
                "src/trial/executor.ts",
                "src/trial/executor-store.ts",
                "src/trial/executor-synthetic.ts",
                "src/storage/postgres/runtime-access.ts",
                "src/trial/scheduled.ts",
              ].includes(resolved)) ||
            (file === "src/trial/executor-synthetic.ts" &&
              [
                "src/providers/oci/client.ts",
                "src/providers/oci/trial-object.ts",
              ].includes(resolved)) ||
            (file === "src/trial/executor.ts" &&
              [
                "src/trial/warnings.ts",
                "src/providers/oci/usage.ts",
                "src/trial/ledger.ts",
                "src/trial/executor-store.ts",
                "src/trial/executor-resources.ts",
                "src/trial/executor-decisions.ts",
                "src/providers/oci/bucket.ts",
                "src/providers/oci/client.ts",
                "src/providers/oci/trial-object.ts",
              ].includes(resolved)) ||
            (file === "src/trial/executor-decisions.ts" &&
              (resolved === "src/trial/ledger.ts" ||
                (typeOnly && resolved === "src/trial/executor-store.ts"))) ||
            (file === "src/trial/executor-store.ts" &&
              [
                "src/trial/preflight.ts",
                "src/trial/ledger.ts",
                "src/providers/oci/bucket.ts",
                "src/providers/oci/trial-object.ts",
              ].includes(resolved)) ||
            (file === "src/trial/executor-resources.ts" &&
              [
                "src/trial/ledger.ts",
                "src/trial/executor-store.ts",
                "src/providers/oci/bucket.ts",
                "src/providers/oci/client.ts",
              ].includes(resolved)) ||
            (file === "src/trial/api.ts" &&
              [
                "src/trial/admission-request.ts",
                "src/trial/preflight.ts",
                "src/trial/ledger.ts",
              ].includes(resolved)) ||
            (file === "src/providers/oci/trial-object.ts" &&
              [
                "src/providers/oci/client.ts",
                "src/providers/oci/bucket.ts",
              ].includes(resolved)) ||
            (file === "src/providers/oci/bucket.ts" &&
              [
                "src/providers/oci/bucket-evidence.ts",
                "src/providers/oci/client.ts",
              ].includes(resolved)) ||
            (file === "src/trial/checkpoint-index.ts" &&
              [
                "src/trial/checkpoint-handler.ts",
                "src/trial/checkpoint-run.ts",
              ].includes(resolved)) ||
            (file === "src/trial/checkpoint-run.ts" &&
              [
                "src/trial/fenced-state.ts",
                "src/trial/fenced-lifecycle.ts",
              ].includes(resolved)) ||
            (file === "src/trial/index.ts" &&
              [
                "src/trial/runtime-probe.ts",
                "src/trial/synthetic-lifecycle.ts",
              ].includes(resolved))
          )
        )
          fail(
            node,
            "architecture",
            "Only the hosted composition root may import the handler and synthetic engine; never import admin tooling.",
          );
        if (file === "scripts/history-server.ts") {
          if (
            resolved !== "src/application/history/api.ts" &&
            resolved !== "src/application/history/runtime.ts" &&
            resolved !== bucketReviewFixture
          )
            fail(
              node,
              "architecture",
              "The History preview may import only its History API, runtime and reviewed loopback fixtures as local modules.",
            );
        } else if (file === bucketReviewFixture) {
          if (!bucketReviewFixtureImports.includes(resolved))
            fail(
              node,
              "architecture",
              "Loopback bucket fixtures may import only their reviewed wire contracts and application read adapters.",
            );
        } else if (
          file.startsWith("scripts/") &&
          !(
            (file === "scripts/hosting-usage.ts" &&
              resolved === hostingUsageContract) ||
            (file === managedOwnerCommand && resolved === managedOwnerIntake) ||
            resolved.startsWith("scripts/") ||
            resolved === "neon.ts" ||
            resolved === "src/trial/deployment.ts"
          )
        )
          fail(
            node,
            "architecture",
            "Scripts may compose other scripts, reviewed usage contracts, deployment configuration and the environment allowlist only.",
          );
        if (!typeOnly) graph.get(file)?.push(resolved);
      } else if (file === bucketReviewFixture) {
        fail(
          node,
          "architecture",
          "Loopback bucket fixtures must use relative imports of reviewed local modules.",
        );
      } else if (
        file === "scripts/history-server.ts" &&
        (path.posix.isAbsolute(name) ||
          path.win32.isAbsolute(name) ||
          name.toLowerCase().startsWith("file:"))
      ) {
        fail(
          node,
          "architecture",
          "Use relative paths for local imports in the History preview.",
        );
      } else if (file.startsWith("src/")) {
        const allowed =
          runtimePackages[/** @type {keyof typeof runtimePackages} */ (file)] ??
          [];
        if (
          !allowed.some(
            (pkg) =>
              name === pkg ||
              (!pkg.startsWith("node:") && name.startsWith(`${pkg}/`)),
          )
        )
          fail(
            node,
            "architecture",
            "Import is outside this runtime owner’s reviewed package allowlist.",
          );
      }
    }

    /** Visit declaration contracts, import forms and disabled-test syntax.
     * @param {ts.Node} node
     */
    function visit(node) {
      if (
        file.startsWith("src/application/") &&
        !file.startsWith("src/application/retained-trial-ledger/") &&
        (ts.isStringLiteralLike(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)) &&
        /\bberth_[a-z0-9_]+"?\s*\./i.test(node.text)
      )
        fail(
          node,
          "architecture",
          "Access retained trial SQL through the named adapter.",
        );
      // verbatimModuleSyntax keeps inline-only type imports as empty runtime imports.
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        dependency(
          node,
          node.moduleSpecifier,
          !!clause?.isTypeOnly ||
            (browserTypeScript &&
              !clause?.name &&
              webTypeOnlyBindings(clause?.namedBindings)),
        );
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier)
        dependency(
          node,
          node.moduleSpecifier,
          node.isTypeOnly ||
            (browserTypeScript && webTypeOnlyBindings(node.exportClause)),
        );
      if (ts.isImportTypeNode(node))
        dependency(
          node,
          ts.isLiteralTypeNode(node.argument)
            ? node.argument.literal
            : undefined,
          true,
        );
      if (ts.isImportEqualsDeclaration(node))
        fail(
          node,
          "architecture",
          "Use ESM imports instead of CommonJS import assignments.",
        );
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword)
          dependency(node, node.arguments[0], false);
        if (
          (production || web) &&
          ts.isIdentifier(node.expression) &&
          ["require", "createRequire"].includes(node.expression.text)
        )
          fail(
            node,
            "architecture",
            "CommonJS loaders bypass the import graph; use ESM imports.",
          );
        if (
          file.startsWith("tests/") &&
          ["skip", "only", "todo"].includes(
            ts.isPropertyAccessExpression(node.expression)
              ? node.expression.name.text
              : ts.isElementAccessExpression(node.expression) &&
                  ts.isStringLiteralLike(node.expression.argumentExpression)
                ? node.expression.argumentExpression.text
                : "",
          )
        )
          fail(
            node,
            "quality",
            "Remove disabled/focused tests; fix the failing behavior.",
          );
      }
      if (
        file.startsWith("tests/") &&
        ts.isPropertyAssignment(node) &&
        ["skip", "only", "todo"].includes(
          ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)
            ? node.name.text
            : "",
        ) &&
        node.initializer.kind !== ts.SyntaxKind.FalseKeyword
      )
        fail(
          node,
          "quality",
          "Test skip/focus options cannot disable verification.",
        );
      if (document) {
        const exported =
          ts.canHaveModifiers(node) &&
          ts
            .getModifiers(node)
            ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        const lines =
          source.getLineAndCharacterOfPosition(node.end).line -
          source.getLineAndCharacterOfPosition(node.getStart(source)).line +
          1;
        const contract =
          ts.isInterfaceDeclaration(node) ||
          ts.isTypeAliasDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isExportAssignment(node) ||
          (ts.isVariableStatement(node) && exported) ||
          (ts.isFunctionDeclaration(node) && (exported || lines >= 6)) ||
          ts.isMethodDeclaration(node) ||
          ts.isGetAccessorDeclaration(node) ||
          ts.isSetAccessorDeclaration(node) ||
          (ts.isConstructorDeclaration(node) && lines >= 6) ||
          (ts.isVariableDeclaration(node) &&
            node.initializer &&
            (ts.isArrowFunction(node.initializer) ||
              ts.isFunctionExpression(node.initializer)) &&
            lines >= 6);
        if (contract) {
          const anchor =
            ts.isVariableDeclaration(node) &&
            ts.isVariableDeclarationList(node.parent) &&
            ts.isVariableStatement(node.parent.parent)
              ? node.parent.parent
              : node;
          const prose = ts
            .getJSDocCommentsAndTags(anchor)
            .some(
              (doc) =>
                ts.isJSDoc(doc) &&
                (typeof doc.comment === "string"
                  ? doc.comment.trim()
                  : doc.comment?.some((p) => p.text.trim())),
            );
          if (!prose)
            fail(
              anchor,
              "documentation",
              "Add attached JSDoc/TSDoc prose explaining purpose, bounds, effects and failures where relevant.",
            );
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(source);
    const seenComments = new Set();

    /** Inspect parser-aligned trivia, including closing tokens, without rescanning template text.
     * @param {ts.Node} node
     */
    function comments(node) {
      const ranges = [
        ...(ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []),
        ...(ts.getTrailingCommentRanges(text, node.end) ?? []),
      ];
      for (const range of ranges) {
        if (seenComments.has(range.pos)) continue;
        seenComments.add(range.pos);
        if (
          /@ts-(?:ignore|nocheck|expect-error)|biome-ignore|eslint-disable|(?:istanbul|c8|v8|node:coverage)\s+(?:ignore|disable)/.test(
            text.slice(range.pos, range.end),
          )
        ) {
          errors.push({
            file,
            line: source.getLineAndCharacterOfPosition(range.pos).line + 1,
            rule: "quality",
            message:
              "Remove suppression directives; fix the cause or propose a reviewed policy change.",
          });
        }
      }
      for (const child of node.getChildren(source)) comments(child);
    }

    comments(source);
  }
  const active = new Set();
  const done = new Set();

  /** Follow runtime edges only; an active-path revisit is a dependency cycle.
   * @param {string} file
   */
  function walk(file) {
    if (active.has(file)) {
      errors.push({
        file,
        line: 1,
        rule: "cycle",
        message:
          "Break the runtime import cycle by moving the shared contract.",
      });
      return;
    }
    if (done.has(file)) return;
    active.add(file);
    for (const next of graph.get(file) ?? []) walk(next);
    active.delete(file);
    done.add(file);
  }

  for (const file of graph.keys()) walk(file);
  return errors;
}

/** Read only owned, nonprivate repository files; unsupported entries fail rather than following links. */
export function checkRepository() {
  const indexed = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  if (indexed.some(privatePath))
    throw Error(
      "private-index: remove private material from the index; do not print its contents.",
    );
  const names = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { encoding: "utf8" },
  ).split("\0");
  /** @type {Record<string,string>} */
  const files = {};
  for (const name of new Set(names))
    if (
      /^(?:src|scripts|tests|tools)\/.*\.(?:ts|mjs)$|^neon\.ts$/.test(name) ||
      /^ui\/tests\/local\/.*\.ts$/.test(name) ||
      (webSource.test(name) && /\.(?:[cm]?[jt]s|tsx|jsx)$/.test(name))
    ) {
      const source = privatePath(name)
        ? null
        : lstatSync(name, { throwIfNoEntry: false });
      // The source inventory follows the working tree while a move is unstaged.
      if (source === undefined && indexed.includes(name)) continue;
      if (!source?.isFile())
        throw Error(
          "source-inventory: private or unsupported source entry; inspect locally.",
        );
      files[name] = readFileSync(name, "utf8");
    }
  return analyze(files, { requireTsExtensions: true });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const errors = checkRepository();
    for (const e of errors)
      console.error(`${e.file}:${e.line} [${e.rule}] ${e.message}`);
    if (errors.length) process.exitCode = 1;
    else console.log("Harness source checks passed.");
  } catch {
    console.error(
      "harness-input: unable to verify repository inputs; inspect paths and Git state privately.",
    );
    process.exitCode = 1;
  }
}
