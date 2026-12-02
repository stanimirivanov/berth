import type { SetupOciBridgeCommand } from "../../../contracts/setup-oci-verification.ts";
import type { managedBucketConnection } from "./managed-bucket-database.ts";

/** Bridge each decision through one parameterized autocommit SQL statement. */
export function postgresSetupOciVerification(
  verify: ReturnType<typeof managedBucketConnection>,
  publish: ReturnType<typeof managedBucketConnection>,
  tenancy: string,
) {
  /** Return the one-row SQL value after a complete protocol exchange. */
  async function execute(
    connect: ReturnType<typeof managedBucketConnection>,
    sql: string,
    parameters: (string | null)[],
  ) {
    return connect(async (client) => {
      const result = await client.query<{ result: unknown }>(sql, parameters);
      if (result.rows.length !== 1 || result.rows[0]?.result == null) {
        throw new Error("OCI Setup ledger unavailable");
      }
      return result.rows[0].result;
    });
  }

  return async (command: SetupOciBridgeCommand): Promise<unknown> => {
    if (command.action === "status") {
      return execute(
        verify,
        "SELECT berth_setup_control.oci_setup_status($1, $2) AS result",
        [tenancy, command.candidate ?? null],
      );
    }
    const identity = [
      tenancy,
      command.authority,
      command.window,
      command.attempt,
    ];
    switch (command.action) {
      case "claim":
        return execute(
          verify,
          "SELECT berth_setup_control.claim_oci_verification_read($1, $2, $3, $4, $5, $6) AS result",
          [...identity, command.step, command.compartment],
        );
      case "record":
        return {
          kind: await execute(
            verify,
            "SELECT berth_setup_control.record_oci_verification_read($1, $2, $3, $4, $5, $6, $7, $8) AS result",
            [
              ...identity,
              command.receipt,
              command.outcome,
              command.chargedAt,
              command.receiptDigest,
            ],
          ),
        };
      case "seal":
        return {
          kind: await execute(
            verify,
            "SELECT berth_setup_control.seal_oci_verification($1, $2, $3, $4) AS result",
            identity,
          ),
        };
      case "activate":
        return {
          kind: await execute(
            publish,
            "SELECT berth_setup_control.activate_oci_verification($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) AS result",
            [
              ...identity,
              command.candidate,
              command.credentialVersion,
              command.expectedRevision,
              command.previousCandidate,
              command.previousCompartment,
              command.region,
              command.namespace,
              command.compartment,
            ],
          ),
        };
    }
  };
}
