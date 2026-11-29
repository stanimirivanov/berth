import { createHash, timingSafeEqual } from "node:crypto";
import {
  type BucketPlanReview,
  decodeBucketReview,
} from "../../../contracts/bucket-review.ts";
import {
  bucketReviewPath,
  readBucketReviewName,
} from "../../../contracts/bucket-review-path.ts";

const tokenShape = /^[A-Za-z0-9_-]{32,128}$/;

/** Admit one authenticated same-origin review, without any write route. */
export function bucketReviewApi(
  token: string,
  review: (name: string) => Promise<BucketPlanReview>,
) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const expected = digest(`Bearer ${token}`);
  /** Keep protected review data and fixed diagnostics out of caches. */
  const reply = (value: unknown, status = 200, headers = {}) =>
    Response.json(value, {
      status,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...headers,
      },
    });
  const unavailable = () => reply({ error: "bucket-review-unavailable" }, 503);
  return {
    /** Reject a bad method, origin or owner bearer before reading any plan evidence. */
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== bucketReviewPath)
        return reply({ error: "not-found" }, 404);
      if (request.method !== "GET")
        return reply({ error: "method-not-allowed" }, 405, { allow: "GET" });
      const origin = request.headers.get("origin");
      const site = request.headers.get("sec-fetch-site");
      if (
        (origin !== null && origin !== url.origin) ||
        (site !== null && site !== "same-origin" && site !== "none")
      )
        return reply({ error: "forbidden" }, 403);
      if (!tokenShape.test(token)) return unavailable();
      const authorization = request.headers.get("authorization") ?? "";
      if (
        authorization.length > 135 ||
        !timingSafeEqual(digest(authorization), expected)
      )
        return reply({ error: "unauthorized" }, 401);
      const name = readBucketReviewName(url);
      if (name === null) return reply({ error: "invalid-bucket-name" }, 400);
      try {
        return reply(decodeBucketReview(await review(name), name));
      } catch {
        return unavailable();
      }
    },
  };
}
