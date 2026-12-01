import type { hostedPostgresClient } from "../application/retained-trial-ledger/hosted-postgres.ts";
import { postgresBucketProvisioning } from "../storage/postgres/bucket-provisioning.ts";
import {
  managedBucketConnection,
  managedBucketDatabaseConfig,
} from "../storage/postgres/managed-bucket-database.ts";
import { managedBucketScope } from "./bindings.ts";

/** An owner intake process cannot open the hosted application or settlement credentials. */
async function unavailableHostedConnection(): Promise<never> {
  throw Error("Hosted database connections are separate");
}

/** Admit evidence from the independent OCI owner procedure using only its separate restricted login. */
export function managedBucketOwnerIntake(
  env: Record<string, string | undefined>,
  open?: typeof hostedPostgresClient,
) {
  const scope = managedBucketScope(env);
  const config = managedBucketDatabaseConfig(
    "removal",
    env.BERTH_MANAGED_OWNER_DATABASE_URL,
  );
  const ledger = postgresBucketProvisioning(
    {
      read: unavailableHostedConnection,
      write: unavailableHostedConnection,
      settlement: unavailableHostedConnection,
      removal: managedBucketConnection("removal", config, open),
    },
    scope,
    undefined,
    { nameRefresh: true },
  );
  return ledger.recordOwnerTeardownEvidence;
}
