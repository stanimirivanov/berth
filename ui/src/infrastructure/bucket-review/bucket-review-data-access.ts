import {
  bucketReviewPath,
  decodeBucketReview,
} from "../../../contracts/bucket-review";
import type { createOwnerSession } from "../../owner-access/owner-session";

/** Review exactly one name through the existing protected owner session. */
export function readBucketReview(
  owner: ReturnType<typeof createOwnerSession>,
  name: string,
  isCurrent: () => boolean,
) {
  const query = new URLSearchParams({ name });
  return owner.read(
    `${bucketReviewPath}?${query}`,
    (body) => decodeBucketReview(body, name),
    isCurrent,
  );
}
