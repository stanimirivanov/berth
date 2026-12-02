import * as Schema from "effect/Schema";
import {
  bucketProvisioningStates,
  bucketTeardownStates,
  isOperationId,
  validTimestamp,
} from "../../../contracts/history-fields.ts";

/** Maximum number of records per History request and response page. */
export const historyPageLimit = 50;

const operationId = Schema.String.check(Schema.makeFilter(isOperationId));
const timestamp = Schema.String.check(Schema.makeFilter(validTimestamp));
const count = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);
const budget = Schema.Struct({
  used: count,
  limit: count,
}).check(Schema.makeFilter(({ used, limit }) => used <= limit));
const record = Schema.Struct({
  operation: operationId,
  kind: Schema.optionalKey(
    Schema.Literals(["bucket-provisioning", "bucket-teardown"]),
  ),
  teardown: Schema.optionalKey(
    Schema.Struct({
      provisioning: operationId,
      instance: operationId,
      name: Schema.String,
      state: Schema.Literals(bucketTeardownStates),
      changedAt: timestamp,
      cleanupRemaining: count,
      removedAt: Schema.optionalKey(timestamp),
      ownerRemovedAt: Schema.optionalKey(timestamp),
    }),
  ),
  provisioning: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Literals(bucketProvisioningStates),
      changedAt: timestamp,
    }),
  ),
  bucketVerifiedAt: Schema.optionalKey(timestamp),
  scheduledStartAt: Schema.optionalKey(timestamp),
  startedAt: timestamp,
  expiresAt: timestamp,
  outcome: Schema.Literals([
    "active",
    "needs-reconciliation",
    "succeeded",
    "failed",
  ]),
  phase: Schema.NullOr(
    Schema.Literals(["bucket", "object", "observe", "cleanup"]),
  ),
  pendingUpload: Schema.Boolean,
  cleanupRequested: Schema.Boolean,
  objectRemoved: Schema.Boolean,
  verdict: Schema.Literal("partial"),
  budgets: Schema.Struct({
    normal: budget,
    cleanup: budget,
    monitoring: Schema.optionalKey(budget),
    neon: Schema.optionalKey(budget),
  }),
  unresolved: Schema.Struct({
    requests: count,
    mutations: count,
  }).check(
    Schema.makeFilter(({ requests, mutations }) => mutations <= requests),
  ),
}).check(
  Schema.makeFilter(
    ({
      kind,
      budgets,
      provisioning,
      bucketVerifiedAt,
      teardown,
      scheduledStartAt,
      startedAt,
      expiresAt,
    }) => {
      if (
        scheduledStartAt !== undefined &&
        (kind !== "bucket-provisioning" ||
          Date.parse(scheduledStartAt) <= Date.parse(startedAt) ||
          Date.parse(scheduledStartAt) >= Date.parse(expiresAt))
      )
        return false;
      if (budgets.cleanup.limit === 0) return false;
      if (kind === "bucket-teardown")
        return (
          teardown !== undefined &&
          budgets.normal.limit === 0 &&
          budgets.monitoring === undefined &&
          budgets.neon === undefined &&
          provisioning === undefined &&
          bucketVerifiedAt === undefined
        );
      if (teardown !== undefined || budgets.normal.limit === 0) return false;
      return kind === "bucket-provisioning"
        ? budgets.monitoring === undefined && budgets.neon === undefined
        : bucketVerifiedAt === undefined &&
            provisioning === undefined &&
            (budgets.monitoring?.limit ?? 0) > 0 &&
            (budgets.neon?.limit ?? 0) > 0;
    },
  ),
);
const page = Schema.Struct({
  items: Schema.Array(record).check(Schema.isMaxLength(historyPageLimit)),
  next: Schema.NullOr(operationId),
});

/** Match canonical identifiers in History request paths, cursors and retained rows. */
export const isHistoryOperationId = Schema.is(operationId);

/** One retained operation's public status and budget evidence. */
export type HistoryDetail = typeof record.Type;

/** Bounded page of public records and its continuation cursor. */
export type HistoryPage = typeof page.Type;

/** Read retained operation history independently of the original execution window. */
export interface HistoryRead {
  /**
   * Read the newest page by default or resume after the supplied cursor.
   * The limit defaults to 20 and accepts integers from 1 through 50.
   */
  list(before?: string | null, limit?: number): Promise<HistoryPage>;
  /** Read one retained record, returning null when the operation has no record. */
  detail(operation: string): Promise<HistoryDetail | null>;
}

/** Decode the owner-reviewed public projection, excluding private ledger state. */
export const decodeHistoryPage = Schema.decodeUnknownSync(page);

/** Preserve null for missing operations in the retained History interface. */
export const decodeHistoryDetail = Schema.decodeUnknownSync(
  Schema.NullOr(record),
);
