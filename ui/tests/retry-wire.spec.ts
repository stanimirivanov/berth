import { expect, test } from "@playwright/test";
import {
  invalidRetryApprovals,
  invalidRetryProposals,
  preciseRetryApproval,
  preciseRetryProposal,
} from "../../tests/fixtures/retry-wire";
import { retryStatus } from "../src/operation-history/retry/retry-contract";

test("the browser Retry decoder preserves PostgreSQL microseconds and offsets", () => {
  expect(
    retryStatus(preciseRetryProposal, preciseRetryProposal.operation),
  ).toEqual(preciseRetryProposal);
  expect(
    retryStatus(preciseRetryApproval, preciseRetryApproval.operation),
  ).toEqual(preciseRetryApproval);
  expect(
    retryStatus(
      preciseRetryApproval,
      preciseRetryApproval.operation,
      preciseRetryApproval.continuation,
    ),
  ).toEqual(preciseRetryApproval);
});

test("the browser Retry decoder rejects invalid dates, precision and approval chronology", () => {
  for (const [reason, body] of Object.entries(invalidRetryProposals)) {
    expect.soft(() => retryStatus(body, body.operation), reason).toThrow();
  }
  for (const [reason, body] of Object.entries(invalidRetryApprovals)) {
    expect.soft(() => retryStatus(body, body.operation), reason).toThrow();
    expect
      .soft(() => retryStatus(body, body.operation, body.continuation), reason)
      .toThrow();
  }
});
