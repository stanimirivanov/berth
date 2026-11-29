import { validTimestamp } from "./history-fields.js";

/** Validate a Retry timestamp without rounding the retained offset or fractional seconds. */
export function validRetryTimestamp(value: unknown): value is string {
  return validTimestamp(value) && !/\.\d{7}/.test(value);
}

/** Compare validated timestamps as UTC instants, including sub-millisecond digits. */
function timestampMicros(value: string): bigint {
  const remainder = /\.\d{3}(\d{1,3})/.exec(value)?.[1];
  return (
    BigInt(Date.parse(value)) * 1000n + BigInt(remainder?.padEnd(3, "0") ?? "0")
  );
}

/** Apply the original proposal bounds to validated Retry timestamps. */
export function validProposalChronology({
  startsAt,
  creationCutoff,
  expiresAt,
  approveBy,
}: {
  startsAt: string;
  creationCutoff: string;
  expiresAt: string;
  approveBy: string;
}): boolean {
  const cutoff = timestampMicros(creationCutoff);
  return (
    timestampMicros(startsAt) < cutoff &&
    cutoff < timestampMicros(expiresAt) &&
    timestampMicros(approveBy) <= cutoff
  );
}

/** Require a retained authorization to expire after both validated instants. */
export function validApprovalChronology({
  startsAt,
  expiresAt,
  approvedAt,
}: {
  startsAt: string;
  expiresAt: string;
  approvedAt: string;
}): boolean {
  const expiry = timestampMicros(expiresAt);
  return (
    timestampMicros(startsAt) < expiry && timestampMicros(approvedAt) < expiry
  );
}
