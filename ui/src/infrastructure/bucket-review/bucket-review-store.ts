import { computed, DestroyRef, inject } from "@angular/core";
import {
  patchState,
  signalStore,
  withComputed,
  withMethods,
  withState,
} from "@ngrx/signals";
import type {
  BucketPlanReview,
  Headroom,
} from "../../../contracts/bucket-review";
import { OWNER_SESSION } from "../../owner-access/owner-session";
import { readBucketReview } from "./bucket-review-data-access";

/** A plan belongs to one entered name and the current owner access session. */
interface ReviewState {
  result: BucketPlanReview | null;
  busy: boolean;
  unavailable: boolean;
  observedThrough: number;
}

const initial: ReviewState = {
  result: null,
  busy: false,
  unavailable: false,
  observedThrough: 0,
};

/** Preserve the distinction between expired qualified evidence and missing evidence. */
function visibleHeadroom<Meter extends Headroom>(
  meter: Meter,
  observedThrough: number,
): Meter | { status: "stale" } {
  return meter.status === "current" &&
    Date.parse(meter.expiresAt) <= observedThrough
    ? { status: "stale" }
    : meter;
}

/** Keep the latest review and advance displayed evidence at its own deadlines. */
export const BucketReviewStore = signalStore(
  withState(initial),
  withComputed(({ result, observedThrough }) => ({
    display: computed(() => {
      const review = result();
      if (review?.kind !== "plan") {
        return review;
      }
      const through = observedThrough();
      return {
        ...review,
        expired:
          review.validUntil !== null &&
          Date.parse(review.validUntil) <= through,
        accountVerified:
          review.accountExpiresAt !== null &&
          Date.parse(review.accountExpiresAt) > through,
        storage: visibleHeadroom(review.storage, through),
        requests: visibleHeadroom(review.requests, through),
        outbound: visibleHeadroom(review.outbound, through),
      };
    }),
  })),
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

    /** A single timeout tracks the next pending deadline against elapsed request time. */
    function scheduleExpiry(
      plan: Extract<BucketPlanReview, { kind: "plan" }>,
      started: number,
      current: () => boolean,
    ) {
      const reviewedAt = Date.parse(plan.reviewedAt);
      const deadlines = [plan.validUntil, plan.accountExpiresAt];
      for (const meter of [plan.storage, plan.requests, plan.outbound]) {
        if (meter.status === "current") {
          deadlines.push(meter.expiresAt);
        }
      }
      const timestamps = deadlines.flatMap((deadline) =>
        deadline === null ? [] : [Date.parse(deadline)],
      );
      const tick = () => {
        if (!current()) {
          return;
        }
        const through = reviewedAt + performance.now() - started;
        patchState(store, { observedThrough: through });
        const next = Math.min(...timestamps.filter((stamp) => stamp > through));
        if (Number.isFinite(next)) {
          expiry = setTimeout(tick, Math.ceil(next - through));
        }
      };
      tick();
    }

    /** An explicit submit reads one review for the current owner and exact name. */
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
      if (result.kind === "plan") {
        scheduleExpiry(result, started, current);
      }
      return result;
    }

    return { reset, review };
  }),
);
