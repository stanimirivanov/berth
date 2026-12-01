import { computed, InjectionToken, signal } from "@angular/core";
import type { NameRefreshRequest } from "../../contracts/bucket-name-refresh";
import { isInventoryCursor } from "../../contracts/inventory";
import { isOperationId } from "../operation-id";
import { bucketNameRefreshPath } from "./bucket-name-refresh-path";
import {
  bucketApprovalPath,
  bucketCancellationPath,
  bucketReviewPath,
  bucketTeardownApprovalPath,
  bucketTeardownReviewPath,
  bucketVerificationPath,
  readBucketReviewName,
} from "./bucket-review-path";
import { d1OwnerPath } from "./d1-fixture-path";
import { ownerEvidencePath } from "./owner-evidence-path";

/** Browser access to retained records from a single owner session. */
type AccessStatus =
  | "signed-out"
  | "invalid"
  | "unverified"
  | "verified"
  | "unauthorized"
  | "forbidden";

/** An outcome safe to hand to the feature that issued the read. */
export type OwnerRead<T> =
  | { kind: "success"; value: T }
  | { kind: "missing" | "unavailable" | "discarded" };

const historyDetail = "/api/history/";

/** Accept only canonical relative paths to the same-origin protected reads. */
function protectedPath(path: string) {
  const url = new URL(path, "https://berth.invalid");
  const { pathname, search } = url;
  return (
    pathname + search === path &&
    (pathname === "/api/history" ||
      pathname === "/api/inventory" ||
      (pathname === "/api/inventory/oci-storage" && !search) ||
      (pathname === bucketReviewPath && readBucketReviewName(url) !== null) ||
      (pathname.startsWith(historyDetail) &&
        !search &&
        isOperationId(pathname.slice(historyDetail.length))))
  );
}

/** Shell-owned credentials and invalidation for protected reads in one tab. */
export function createOwnerSession(
  send: typeof fetch = (input, init) => fetch(input, init),
) {
  let token: string | null = null;
  let generation = 0;
  const state = signal<AccessStatus>("signed-out");
  const clearListeners = new Set<() => void>();
  const status = state.asReadonly();
  const canRead = computed(
    () => status() === "unverified" || status() === "verified",
  );

  /** Admit a locally valid token without treating it as server-verified. */
  function connect(value: string) {
    if (token !== null || status() === "forbidden") {
      return false;
    }
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(value)) {
      state.set("invalid");
      return false;
    }
    token = value;
    state.set("unverified");
    return true;
  }

  /** Clear this token and every consumer's protected state. */
  function disconnect() {
    clear("signed-out");
  }

  /** Register a synchronous consumer reset and return its unsubscribe function. */
  function onClear(reset: () => void) {
    clearListeners.add(reset);
    return () => {
      clearListeners.delete(reset);
    };
  }

  /** Keep denials session-wide and discard obsolete data before verification.
   * Consumers invalidate their pending identities in onClear and recheck their
   * request identity before applying the returned result.
   */
  async function protectedRequest<T>(
    path: string,
    submission: string | undefined,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    const readToken = token;
    const epoch = generation;
    const current = () => epoch === generation && isCurrent();
    if (readToken === null || !current()) {
      return { kind: "discarded" };
    }

    try {
      const response = await send(path, {
        ...(submission === undefined
          ? { method: "GET" }
          : { method: "POST", body: submission }),
        headers: {
          authorization: `Bearer ${readToken}`,
          ...(submission === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (
        epoch === generation &&
        (response.status === 401 || response.status === 403)
      ) {
        clear(response.status === 401 ? "unauthorized" : "forbidden");
      }
      const actionable =
        submission !== undefined && [400, 409].includes(response.status);
      if (!current() || (!response.ok && !actionable)) {
        void response.body?.cancel().catch(() => {});
        if (!current()) {
          return { kind: "discarded" };
        }
        return { kind: response.status === 404 ? "missing" : "unavailable" };
      }

      const body: unknown = await response.json();
      if (!current()) {
        return { kind: "discarded" };
      }
      const value = decode(body);
      if (!current()) {
        return { kind: "discarded" };
      }
      state.set("verified");
      return { kind: "success", value };
    } catch {
      return { kind: current() ? "unavailable" : "discarded" };
    }
  }

  /** Invalidate credentials before clearing request identities and snapshots. */
  function clear(status: "signed-out" | "unauthorized" | "forbidden") {
    generation++;
    token = null;
    state.set(status);
    for (const reset of clearListeners) {
      try {
        reset();
      } catch {
        // Continue clearing the remaining consumers after a reset failure.
      }
    }
  }

  /** Read a fixed same-origin path using the shared tab-memory credential. */
  function read<T>(
    path: string,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    return protectedPath(path)
      ? protectedRequest(path, undefined, decode, isCurrent)
      : Promise.resolve({ kind: "unavailable" });
  }

  /** Read the latest refresh or the exact attempt returned for an owner intent. */
  function readNameRefresh<T>(
    id: string | undefined,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    if (
      bucketNameRefreshPath === null ||
      status() !== "verified" ||
      (id !== undefined && !isOperationId(id))
    ) {
      return Promise.resolve({ kind: "unavailable" });
    }
    const path =
      id === undefined
        ? bucketNameRefreshPath
        : `${bucketNameRefreshPath}?id=${id}`;
    return protectedRequest(path, undefined, decode, isCurrent);
  }

  /** Send a deliberate start through the fixed managed route and verified owner session. */
  function startNameRefresh<T>(
    intent: NameRefreshRequest,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    return bucketNameRefreshPath === null || status() !== "verified"
      ? Promise.resolve({ kind: "unavailable" })
      : protectedRequest(
          bucketNameRefreshPath,
          JSON.stringify(intent),
          decode,
          isCurrent,
        );
  }

  /** Submit one scoped evidence observation with the credential already used for this visit. */
  function submitAllowanceEvidence<T>(
    body: unknown,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    return ownerEvidencePath === null
      ? Promise.resolve({ kind: "unavailable" })
      : protectedRequest(
          ownerEvidencePath,
          JSON.stringify(body),
          decode,
          isCurrent,
        );
  }

  /** Approve exactly one server-authored review with the verified owner credential. */
  function approveBucket<T>(
    plan: string,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    return bucketApprovalPath === null ||
      status() !== "verified" ||
      !isOperationId(plan)
      ? Promise.resolve({ kind: "unavailable" })
      : protectedRequest(
          bucketApprovalPath,
          JSON.stringify({ plan }),
          decode,
          isCurrent,
        );
  }

  const canCancelBucket = computed(
    () => bucketCancellationPath !== null && status() === "verified",
  );

  /** Withdraw the exact pending operation using the same verified owner credential. */
  function cancelBucket<T>(
    operation: string,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    if (
      bucketCancellationPath === null ||
      !canCancelBucket() ||
      !isOperationId(operation)
    ) {
      return Promise.resolve({ kind: "unavailable" });
    }
    return protectedRequest(
      bucketCancellationPath,
      JSON.stringify({ operation }),
      decode,
      isCurrent,
    );
  }

  const canVerifyBucket = computed(
    () => bucketVerificationPath !== null && status() === "verified",
  );

  /** Request one read for the exact instance using the current verified owner session. */
  function verifyBucket<T>(
    instance: string,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    if (
      bucketVerificationPath === null ||
      !canVerifyBucket() ||
      !isInventoryCursor(instance)
    ) {
      return Promise.resolve({ kind: "unavailable" });
    }
    return protectedRequest(
      bucketVerificationPath,
      JSON.stringify({ instance }),
      decode,
      isCurrent,
    );
  }

  const canTeardownBucket = computed(
    () =>
      bucketTeardownReviewPath !== null &&
      bucketTeardownApprovalPath !== null &&
      status() === "verified",
  );

  /** Request a plan for one exact instance in the existing verified owner session. */
  function reviewTeardown<T>(
    instance: string,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    return bucketTeardownReviewPath !== null &&
      canTeardownBucket() &&
      isOperationId(instance)
      ? protectedRequest(
          bucketTeardownReviewPath,
          JSON.stringify({ instance }),
          decode,
          isCurrent,
        )
      : Promise.resolve({ kind: "unavailable" });
  }

  /** Authorize the saved plan through the fixed same-origin route. */
  function approveTeardown<T>(
    plan: string,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    return bucketTeardownApprovalPath !== null &&
      canTeardownBucket() &&
      isOperationId(plan)
      ? protectedRequest(
          bucketTeardownApprovalPath,
          JSON.stringify({ plan }),
          decode,
          isCurrent,
        )
      : Promise.resolve({ kind: "unavailable" });
  }

  /** Send a fixture-only read or approval through the same verified owner session. */
  function runD1Fixture<T>(
    operation: string | null,
    submission: string | undefined,
    decode: (body: unknown) => T,
    isCurrent: () => boolean,
  ): Promise<OwnerRead<T>> {
    if (
      d1OwnerPath === null ||
      status() !== "verified" ||
      (operation !== null &&
        (!isOperationId(operation) || submission !== undefined))
    ) {
      return Promise.resolve({ kind: "unavailable" });
    }
    return protectedRequest(
      operation === null
        ? d1OwnerPath
        : `${d1OwnerPath}?operation=${operation}`,
      submission,
      decode,
      isCurrent,
    );
  }

  return {
    status,
    canRead,
    connect,
    disconnect,
    onClear,
    read,
    readNameRefresh,
    startNameRefresh,
    submitAllowanceEvidence,
    runD1Fixture,
    approveBucket,
    canCancelBucket,
    cancelBucket,
    canVerifyBucket,
    verifyBucket,
    canTeardownBucket,
    reviewTeardown,
    approveTeardown,
  };
}

/** One owner session is provided by the shell for its routed features. */
export const OWNER_SESSION = new InjectionToken<
  ReturnType<typeof createOwnerSession>
>("Owner session");
