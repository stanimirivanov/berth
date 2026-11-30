import { createHash, timingSafeEqual } from "node:crypto";
import {
  type BucketApproval,
  type BucketPlanReview,
  decodeBucketReview,
} from "../../../contracts/bucket-review.ts";
import {
  bucketApprovalPath,
  bucketCancellationPath,
  bucketReviewPath,
  bucketVerificationPath,
  readBucketReviewName,
} from "../../../contracts/bucket-review-path.ts";
import {
  type BucketTeardownPlan,
  bucketTeardownApprovalPath,
  bucketTeardownReviewPath,
  decodeBucketTeardownPlan,
} from "../../../contracts/bucket-teardown.ts";
import { isOperationId } from "../../../contracts/history-fields.ts";
import {
  type BucketVerificationResult,
  decodeBucketVerification,
  isInventoryCursor,
} from "../../../contracts/inventory.ts";
import { boundedJson, requestBodySignal } from "../../http/bounded-json.ts";

const tokenShape = /^[A-Za-z0-9_-]{32,128}$/;

/** Admit a same-origin review and, when composed with the owner action, its explicit approval. */
export function bucketReviewApi(
  token: string,
  review: (name: string) => Promise<BucketPlanReview>,
  approve?: (id: string) => Promise<BucketApproval | null>,
  cancel?: (operation: string) => Promise<boolean>,
  verify?: (instance: string) => Promise<BucketVerificationResult | null>,
  teardown?: {
    review(instance: string): Promise<BucketTeardownPlan | null>;
    approve(id: string): Promise<BucketApproval | null>;
  },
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
      const action =
        teardown && url.pathname === bucketTeardownReviewPath
          ? {
              field: "instance",
              run: async (id: string) => {
                const plan = await teardown.review(id);
                return plan && decodeBucketTeardownPlan(plan, id);
              },
            }
          : teardown && url.pathname === bucketTeardownApprovalPath
            ? { field: "plan", run: teardown.approve }
            : url.pathname === bucketApprovalPath && approve
              ? { field: "plan", run: approve }
              : url.pathname === bucketCancellationPath && cancel
                ? {
                    field: "operation",
                    run: async (id: string) =>
                      (await cancel(id)) ? { kind: "cancelled" } : null,
                  }
                : url.pathname === bucketVerificationPath && verify
                  ? {
                      field: "instance",
                      run: async (instance: string) => {
                        const result = await verify(instance);
                        return (
                          result && decodeBucketVerification(result, instance)
                        );
                      },
                    }
                  : undefined;
      if (url.pathname !== bucketReviewPath && !action)
        return reply({ error: "not-found" }, 404);
      const method = action ? "POST" : "GET";
      if (request.method !== method)
        return reply({ error: "method-not-allowed" }, 405, { allow: method });
      const origin = request.headers.get("origin");
      const site = request.headers.get("sec-fetch-site");
      if (
        (action
          ? origin !== url.origin
          : origin !== null && origin !== url.origin) ||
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
      if (action) {
        let id: unknown;
        try {
          if (
            url.search ||
            request.headers.get("content-type") !== "application/json"
          )
            throw Error();
          const body = await boundedJson(
            request.body,
            requestBodySignal(request, 1000),
            128,
          );
          if (
            !body ||
            typeof body !== "object" ||
            !(action.field in body) ||
            Object.keys(body).length !== 1
          )
            throw Error();
          id = (body as Record<string, unknown>)[action.field];
          if (
            typeof id !== "string" ||
            !(action.field === "instance"
              ? isInventoryCursor(id)
              : isOperationId(id))
          )
            throw Error();
        } catch {
          return reply({ kind: "rejected" }, 400);
        }
        try {
          const result = await action.run(id);
          return result ? reply(result) : reply({ kind: "rejected" }, 409);
        } catch {
          return unavailable();
        }
      }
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
