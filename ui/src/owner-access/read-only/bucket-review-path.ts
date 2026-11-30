/** The read-only release admits no bucket review requests. */
export const bucketReviewPath: string | null = null;

/** Disable request admission for the omitted capability. */
export function readBucketReviewName(_url: URL): string | null {
  return null;
}

/** Release builds cannot submit a bucket approval. */
export const bucketApprovalPath: string | null = null;

/** Release builds cannot withdraw a provisioning approval. */
export const bucketCancellationPath: string | null = null;

/** Release builds omit managed bucket verification. */
export const bucketVerificationPath: string | null = null;

/** Release builds omit both teardown actions. */
export const bucketTeardownReviewPath: string | null = null;
export const bucketTeardownApprovalPath: string | null = null;
