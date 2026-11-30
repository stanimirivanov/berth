import { parseArgs } from "node:util";
import { managedBucketOwnerIntake } from "../src/managed-bucket/owner-intake.ts";
import { readPrivateText } from "./oci-files.ts";

/** Submit one reviewed receipt with the separate owner login. Preserve it after an uncertain acknowledgement. */
async function main() {
  const { values } = parseArgs({
    options: {
      "scope-file": { type: "string" },
      "database-url-file": { type: "string" },
      "receipt-file": { type: "string" },
    },
  });
  const scopeFile = values["scope-file"];
  const databaseFile = values["database-url-file"];
  const receiptFile = values["receipt-file"];
  if (!scopeFile || !databaseFile || !receiptFile) throw Error();

  const scope = JSON.parse(await readPrivateText(scopeFile));
  const input: unknown = JSON.parse(await readPrivateText(receiptFile));
  const intake = managedBucketOwnerIntake({
    BERTH_OCI_TENANCY: scope.tenancy,
    BERTH_OCI_NAMESPACE: scope.namespace,
    BERTH_OCI_REGION: scope.region,
    BERTH_OCI_COMPARTMENT: scope.compartment,
    BERTH_MANAGED_OWNER_DATABASE_URL: (
      await readPrivateText(databaseFile)
    ).trim(),
  });
  const result = await intake(input);
  console.log(JSON.stringify({ result }));
  if (result === "rejected") process.exitCode = 1;
}

main().catch(() => {
  console.error(
    "Managed bucket receipt submission stopped. Preserve the private receipt and reconcile before retrying. Pass absolute owner-only paths using --scope-file, --database-url-file and --receipt-file.",
  );
  process.exitCode = 1;
});
