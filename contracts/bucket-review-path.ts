/** Fixed read-only endpoint used by the local review preview. */
export const bucketReviewPath = "/api/inventory/bucket-review";

/** OCI bucket names are case-sensitive and accept only these ASCII characters. */
export function isBucketName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 256 &&
    !/[^A-Za-z0-9._-]/.test(value)
  );
}

/** Validate the exact UTC instant submitted for a one-time execution start. */
export function isExecutionStart(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length !== 24 ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  return new Date(value).toISOString() === value;
}

/** Read the proposed start separately from the exact bucket name. */
export function readBucketReviewInput(
  url: URL,
): { name: string; startsAt?: string } | null {
  // The longest encoded query includes a 256-character name and two escaped colons.
  if (url.pathname !== bucketReviewPath || url.search.length > 300) return null;
  const name = url.searchParams.get("name");
  const startsAt = url.searchParams.get("startsAt");
  if (!isBucketName(name)) return null;
  if (startsAt === null) return url.searchParams.size === 1 ? { name } : null;
  return url.searchParams.size === 2 && isExecutionStart(startsAt)
    ? { name, startsAt }
    : null;
}

/** Explicit owner approval exists only on the locally qualified action surface. */
export const bucketApprovalPath = "/api/inventory/bucket-approval";

/** The local owner can withdraw pending provisioning by operation identity from History. */
export const bucketCancellationPath = "/api/history/cancel-provisioning";

/** The local owner can request one read of an exact managed bucket. */
export const bucketVerificationPath = "/api/inventory/verify-bucket";
