import type { SetupRuntimeEvidence } from "../../../contracts/setup-readiness.ts";
import {
  isSetupTargetActivationKind,
  isSetupTargetAuthority,
  isSetupTargetRevision,
  type SetupTargetActivation,
  type SetupTargetProvider,
} from "../../../contracts/setup-target.ts";
import type { managedBucketConnection } from "./managed-bucket-database.ts";

/** Use the ledger's restricted activation functions without touching provider credentials. */
export function postgresSetupTarget(
  connect: ReturnType<typeof managedBucketConnection>,
  tenancy: string,
) {
  return {
    /** Resolve the active pointer after a fresh load or an unacknowledged activation. */
    read(provider: SetupTargetProvider) {
      return connect(async (sql) => {
        const { rows } = await sql.query<{ state: unknown }>(
          "SELECT berth_setup_control.active_revision($1, $2) AS state",
          [tenancy, provider],
        );
        const state = rows[0]?.state;
        if (
          !state ||
          typeof state !== "object" ||
          !("authority" in state) ||
          !isSetupTargetAuthority(state.authority) ||
          !("revision" in state) ||
          (state.revision !== null && !isSetupTargetRevision(state.revision))
        ) {
          throw new Error("Invalid saved Setup revision");
        }
        return { authority: state.authority, revision: state.revision };
      });
    },
    /** Confirm a runtime only while its previously read revision pair is current. */
    confirm(
      { authority, neonRevision, ociRevision }: SetupRuntimeEvidence,
      binding: string,
    ) {
      return connect(async (sql) => {
        const { rows } = await sql.query<{ confirmed: boolean }>(
          "SELECT berth_setup_control.confirm_runtime($1, $2, $3, $4, $5) AS confirmed",
          [tenancy, authority, neonRevision, ociRevision, binding],
        );
        return rows[0]?.confirmed === true;
      });
    },
    /** Check blockers and compare-and-publish within the same ledger transaction. */
    activate({
      authority,
      provider,
      previous,
      revision,
    }: SetupTargetActivation) {
      return connect(async (sql) => {
        const { rows } = await sql.query<{ kind: unknown }>(
          "SELECT berth_setup_control.activate($1, $2, $3, $4, $5) AS kind",
          [tenancy, provider, previous, revision, authority],
        );
        const kind = rows[0]?.kind;
        if (!isSetupTargetActivationKind(kind)) {
          throw new Error("Invalid Setup activation result");
        }
        return kind;
      });
    },
  };
}
