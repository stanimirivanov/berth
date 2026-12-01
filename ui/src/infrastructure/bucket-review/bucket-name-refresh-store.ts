import { DestroyRef, inject } from "@angular/core";
import {
  patchState,
  signalStore,
  withHooks,
  withMethods,
  withState,
} from "@ngrx/signals";
import type { NameRefreshGap } from "../../../contracts/bucket-name-refresh";
import {
  decodeNameRefreshStart,
  decodeNameRefreshStatus,
  type NameRefreshMode,
  type NameRefreshRequest,
  type NameRefreshStatus,
} from "../../../contracts/bucket-name-refresh";
import { OWNER_SESSION } from "../../owner-access/owner-session";

/** Retain the last saved status and the deliberate request while its outcome is uncertain. */
interface RefreshState {
  status: NameRefreshStatus | null;
  busy: "starting" | "checking" | null;
  unavailable: boolean;
  retryIntent: NameRefreshRequest | null;
  rejection: NameRefreshGap | null;
}

const initial: RefreshState = {
  status: null,
  busy: null,
  unavailable: false,
  retryIntent: null,
  rejection: null,
};

/** Keep saved refresh status within one verified owner session and panel visit. */
export const BucketNameRefreshStore = signalStore(
  withState(initial),
  withMethods((store) => {
    const owner = inject(OWNER_SESSION);
    let generation = 0;
    let statusId: string | undefined;

    /** Invalidate pending replies on owner denial, disconnect and panel exit. */
    function reset() {
      generation++;
      statusId = undefined;
      patchState(store, initial);
    }

    const unsubscribe = owner.onClear(reset);
    inject(DestroyRef).onDestroy(() => {
      unsubscribe();
      reset();
    });

    /** Retain the last known status when a subsequent read is unavailable. */
    async function readStatus(current: () => boolean) {
      const id = statusId;
      patchState(store, { busy: "checking", unavailable: false });
      const response = await owner.readNameRefresh(
        id,
        (body) => decodeNameRefreshStatus(body, id),
        current,
      );
      if (!current() || response.kind === "discarded") {
        return;
      }
      if (response.kind === "success") {
        statusId = undefined;
        patchState(store, { status: response.value, busy: null });
      } else {
        patchState(store, { busy: null, unavailable: true });
      }
    }

    /** Check retained status on entering the panel or after an explicit status request. */
    async function check() {
      if (store.busy() || owner.status() !== "verified") {
        return;
      }
      const request = generation;
      await readStatus(() => request === generation);
    }

    /** Reuse the request ID when the owner retries an intent with an uncertain receipt. */
    async function submit(intent: NameRefreshRequest) {
      const request = generation;
      const current = () => request === generation;
      patchState(store, {
        busy: "starting",
        rejection: null,
        unavailable: false,
      });
      const response = await owner.startNameRefresh(
        intent,
        decodeNameRefreshStart,
        current,
      );
      if (!current() || response.kind === "discarded") {
        return;
      }
      statusId = undefined;
      if (response.kind === "success") {
        patchState(store, { retryIntent: null });
        if (response.value.kind === "accepted") {
          statusId = response.value.id;
        } else {
          patchState(store, { rejection: response.value.reason });
        }
      } else {
        patchState(store, { retryIntent: intent });
      }
      await readStatus(current);
    }

    /** Send a new intent only for an explicit action available to this owner. */
    function start(mode: NameRefreshMode) {
      if (
        store.busy() ||
        store.retryIntent() ||
        owner.status() !== "verified" ||
        (mode === "diagnostic" && !store.status()?.diagnosticEligible)
      ) {
        return;
      }
      void submit({ requestId: crypto.randomUUID(), mode });
    }

    /** Recover the original receipt without enqueueing a second attempt. */
    function retry() {
      const intent = store.retryIntent();
      if (intent && !store.busy() && owner.status() === "verified") {
        void submit(intent);
      }
    }

    return { check, start, retry };
  }),
  withHooks({ onInit: (store) => void store.check() }),
);
