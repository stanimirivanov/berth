import { DestroyRef, inject } from "@angular/core";
import { patchState, signalStore, withMethods, withState } from "@ngrx/signals";
import type { BucketPlanReview } from "../../../contracts/bucket-review";
import { OWNER_SESSION } from "../../owner-access/owner-session";
import { readBucketReview } from "./bucket-review-data-access";

/** A plan belongs to one entered name and the current owner access session. */
interface ReviewState {
  result: BucketPlanReview | null;
  busy: boolean;
  unavailable: boolean;
  expired: boolean;
}

const initial: ReviewState = {
  result: null,
  busy: false,
  unavailable: false,
  expired: false,
};

/** Keep only the latest review and expire its provisional eligibility without polling. */
export const BucketReviewStore = signalStore(
  withState(initial),
  withMethods((store) => {
    const owner = inject(OWNER_SESSION);
    let generation = 0;
    let expiry: ReturnType<typeof setTimeout> | undefined;

    /** Invalidate pending responses before clearing protected data. */
    function reset() {
      generation++;
      clearTimeout(expiry);
      patchState(store, initial);
    }

    const unsubscribe = owner.onClear(reset);
    inject(DestroyRef).onDestroy(() => {
      unsubscribe();
      reset();
    });

    /** An explicit submit fires a single read and uses elapsed time for the qualification deadline. */
    async function review(name: string) {
      reset();
      if (owner.status() !== "verified") {
        return undefined;
      }
      const request = generation;
      const started = performance.now();
      const current = () => request === generation;
      patchState(store, { busy: true });
      const response = await readBucketReview(owner, name, current);
      if (!current() || response.kind === "discarded") {
        return undefined;
      }
      if (response.kind !== "success") {
        patchState(store, { busy: false, unavailable: true });
        return undefined;
      }
      const result = response.value;
      patchState(store, { busy: false, result });
      if (result.kind === "plan" && result.validUntil !== null) {
        const remaining =
          Date.parse(result.validUntil) -
          Date.parse(result.reviewedAt) -
          (performance.now() - started);
        if (remaining <= 0) {
          patchState(store, { expired: true });
        } else {
          expiry = setTimeout(
            () => patchState(store, { expired: true }),
            remaining,
          );
        }
      }
      return result;
    }

    return { reset, review };
  }),
);
