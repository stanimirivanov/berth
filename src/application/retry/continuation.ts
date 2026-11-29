import * as Schema from "effect/Schema";
import { isBucketName } from "../../../contracts/bucket-review-path.ts";
import {
  monthlyAllowance,
  storageAllowance,
} from "../../../contracts/oci-storage.ts";
import {
  validApprovalChronology,
  validProposalChronology,
} from "../../../contracts/retry-timing.ts";
import {
  type RetrySession,
  retryId,
  retryTargetFields,
  retryTimestamp,
} from "./contract.ts";

const ownerProcedure = Schema.Literal(
  "https://github.com/stanimirivanov/berth/blob/main/docs/trial/retry-continuation.md",
);
const stop = Schema.Union([
  Schema.Struct({
    operation: retryId,
    stage: Schema.Literal("checking-provider"),
    reason: Schema.Literal("reconciliation-in-progress"),
    ownerProcedure,
  }),
  Schema.Struct({
    operation: retryId,
    stage: Schema.Literal("needs-attention"),
    reason: Schema.Literals([
      "reconciliation-required",
      "reconciliation-stopped",
      "original-authority-unavailable",
      "source-not-safe",
      "preparation-required",
      "preparation-changed",
      "preparation-withdrawn",
      "proposal-expired",
      "executor-slot-unavailable",
      "allowance-evidence-unqualified",
      "credential-evidence-unqualified",
      "cleanup-evidence-unqualified",
      "unresolved-prior-write",
      "retry-capacity-exhausted",
      "execution-stopped",
    ]),
    ownerProcedure,
  }),
]);
const proposalFields = {
  operation: retryId,
  stage: Schema.Literal("waiting-for-approval"),
  proposal: retryId,
  evidence: Schema.Struct({
    observedAt: retryTimestamp,
    allowanceCheckedAt: retryTimestamp,
    iamCheckedAt: retryTimestamp,
    reference: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,80}$/)),
  }),
  startsAt: retryTimestamp,
  creationCutoff: retryTimestamp,
  expiresAt: retryTimestamp,
  approveBy: retryTimestamp,
  limits: Schema.Struct({
    normal: Schema.Literal(160),
    cleanup: Schema.Literal(40),
    monitoring: Schema.Literal(20),
    application: Schema.Literal(64),
    applicationCleanup: Schema.Literal(12),
    attemptsPerAction: Schema.Literal(3),
  }),
};
const proposal = Schema.Union([
  Schema.Struct({
    ...proposalFields,
    target: Schema.Struct({ ...retryTargetFields, instance: Schema.Null }),
    steps: Schema.Tuple([
      Schema.Literal("create-bucket"),
      Schema.Literal("upload-fixture"),
      Schema.Literal("verify-and-clean-up"),
    ]),
  }),
  Schema.Struct({
    ...proposalFields,
    target: Schema.Struct({ ...retryTargetFields, instance: retryId }),
    steps: Schema.Tuple([
      Schema.Literal("upload-fixture"),
      Schema.Literal("verify-and-remove-fixture"),
    ]),
  }),
]).check(Schema.makeFilter(validProposalChronology));
const bucketProposal = Schema.Struct({
  operation: retryId,
  kind: Schema.Literal("bucket-provisioning"),
  stage: Schema.Literal("waiting-for-approval"),
  proposal: retryId,
  target: Schema.Struct({
    ...retryTargetFields,
    bucket: Schema.String.check(Schema.makeFilter(isBucketName)),
    instance: retryId,
  }),
  evidence: Schema.Struct({
    observedAt: retryTimestamp,
    allowanceCheckedAt: retryTimestamp,
    reference: retryId,
  }),
  startsAt: retryTimestamp,
  creationCutoff: retryTimestamp,
  expiresAt: retryTimestamp,
  approveBy: retryTimestamp,
  limits: Schema.Struct({
    normal: Schema.Literal(2),
    cleanup: Schema.Literal(40),
  }),
  steps: Schema.Tuple([
    Schema.Literal("create-bucket"),
    Schema.Literal("verify-bucket"),
  ]),
  headroom: Schema.Struct({
    storageBytes: Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(storageAllowance),
    ),
    monthlyRequests: Schema.Number.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(2),
      Schema.isLessThanOrEqualTo(monthlyAllowance.requests),
    ),
  }),
}).check(Schema.makeFilter(validProposalChronology));
const approvalFields = {
  operation: retryId,
  scope: Schema.Literal("after-expiry"),
  continuation: retryId,
  authorization: Schema.Literal("approved"),
  approvedAt: retryTimestamp,
  startsAt: retryTimestamp,
  expiresAt: retryTimestamp,
  ownerProcedure,
  kind: Schema.optionalKey(Schema.Literal("bucket-provisioning")),
  requests: Schema.optionalKey(
    Schema.Struct({
      spent: Schema.Literals([0, 1, 2]),
      unresolved: Schema.Literals([0, 1, 2]),
    }).check(Schema.makeFilter(({ spent, unresolved }) => unresolved <= spent)),
  ),
};
const approval = Schema.Union([
  Schema.Struct({
    ...approvalFields,
    stage: Schema.Literal("continuing-provisioning"),
    progress: Schema.Literals(["awaiting-activation", "executing"]),
    reason: Schema.Null,
  }),
  Schema.Struct({
    ...approvalFields,
    stage: Schema.Literal("completed"),
    progress: Schema.Literal("completed"),
    observedAt: Schema.optionalKey(retryTimestamp),
    reason: Schema.Null,
  }),
  Schema.Struct({
    ...approvalFields,
    stage: Schema.Literal("needs-attention"),
    progress: Schema.Literal("stopped"),
    reason: Schema.Literals([
      "authorization-withdrawn",
      "source-changed",
      "activation-expired",
      "execution-stopped",
      "unresolved-prior-write",
    ]),
  }),
]).check(
  Schema.makeFilter(validApprovalChronology),
  Schema.makeFilter(
    ({ kind, requests }) =>
      (kind === "bucket-provisioning") === (requests !== undefined),
  ),
);

/** Decode a status read, keeping private retained and provider fields out of the UI. */
export const decodeContinuation = Schema.decodeUnknownSync(
  Schema.NullOr(
    Schema.Union([
      approval,
      stop,
      Schema.Struct({
        operation: retryId,
        stage: Schema.Literals(["continuing-provisioning", "completed"]),
        scope: Schema.Literal("original-window"),
        expiresAt: retryTimestamp,
        creationCutoff: retryTimestamp,
      }),
      Schema.Struct({
        operation: retryId,
        kind: Schema.Literal("bucket-provisioning"),
        stage: Schema.Literal("completed"),
        scope: Schema.Literals(["original-window", "after-expiry"]),
        observedAt: retryTimestamp,
      }),
      bucketProposal,
      proposal,
    ]),
  ),
);

/** An approval must yield a retained authorization or null if it is unavailable. */
export const decodeApproval = Schema.decodeUnknownSync(Schema.NullOr(approval));

/** Owner Retry reads a retained continuation or accepts exactly one previously displayed proposal. */
export type RetryContinuation = (
  operation: string,
  proposal: string | null,
  session?: RetrySession,
) => Promise<ReturnType<typeof decodeContinuation>>;
