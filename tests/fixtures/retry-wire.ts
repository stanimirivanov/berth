const operation = "62ebd914-6089-4e41-81a4-75081cb1cef3";
const continuation = "6db13184-54af-42e7-894b-ca5a155c2e16";
const procedure =
  "https://github.com/stanimirivanov/berth/blob/main/docs/trial/retry-continuation.md";

/** A proposal with three successive PostgreSQL microseconds and equivalent cutoff offsets. */
export const preciseRetryProposal = {
  operation,
  proposal: continuation,
  stage: "waiting-for-approval",
  target: {
    region: "eu-frankfurt-1",
    compartment: "ocid1.compartment.oc1..fixture",
    namespace: "fixture",
    bucket: "berth-62ebd91460894e4181a475081cb1cef3",
    instance: null,
  },
  steps: ["create-bucket", "upload-fixture", "verify-and-clean-up"],
  evidence: {
    observedAt: "2028-02-29T20:00:00.1+00:00",
    allowanceCheckedAt: "2028-02-29T20:00:00.12Z",
    iamCheckedAt: "2028-02-29T20:00:00.12345Z",
    reference: "fixture-review",
  },
  startsAt: "2028-03-01T00:00:00.000001+02:00",
  creationCutoff: "2028-02-29T22:00:00.000002Z",
  expiresAt: "2028-02-29T17:00:00.000003-05:00",
  approveBy: "2028-02-29T23:00:00.000002+01:00",
  limits: {
    normal: 160,
    cleanup: 40,
    monitoring: 20,
    application: 64,
    applicationCleanup: 12,
    attemptsPerAction: 3,
  },
};

/** Approval before the scheduled start, with all three instants inside one millisecond. */
export const preciseRetryApproval = {
  operation,
  continuation,
  stage: "continuing-provisioning",
  scope: "after-expiry",
  authorization: "approved",
  progress: "awaiting-activation",
  reason: null,
  ownerProcedure: procedure,
  approvedAt: "2028-03-01T00:00:00.000001+02:00",
  startsAt: "2028-02-29T22:00:00.000002Z",
  expiresAt: "2028-02-29T17:00:00.000003-05:00",
};

const spacedProposal = {
  ...preciseRetryProposal,
  startsAt: "2028-02-29T21:59:00Z",
  expiresAt: "2028-02-29T22:01:00Z",
};

/** Proposal bounds and evidence invalid independently of the rest of the response. */
export const invalidRetryProposals = {
  "impossible date": {
    ...spacedProposal,
    evidence: {
      ...preciseRetryProposal.evidence,
      observedAt: "2028-02-30T20:00:00Z",
    },
  },
  "hour 24": {
    ...spacedProposal,
    evidence: {
      ...preciseRetryProposal.evidence,
      iamCheckedAt: "2028-02-29T24:00:00Z",
    },
  },
  "more than six fractional digits": {
    ...spacedProposal,
    evidence: {
      ...preciseRetryProposal.evidence,
      allowanceCheckedAt: "2028-02-29T20:00:00.1234567Z",
    },
  },
  "approve-by one microsecond after cutoff": {
    ...spacedProposal,
    approveBy: "2028-02-29T23:00:00.000003+01:00",
  },
};

/** An approval must expire strictly after both the approval time and scheduled start. */
export const invalidRetryApprovals = {
  "expiry at approval": {
    ...preciseRetryApproval,
    approvedAt: "2028-02-29T22:00:00.000003Z",
  },
  "expiry before start": {
    ...preciseRetryApproval,
    startsAt: "2028-02-29T22:00:00.000004Z",
  },
};
