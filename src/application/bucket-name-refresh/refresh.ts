import { isBucketName } from "../../../contracts/bucket-review-path.ts";
import { untilAborted } from "../../http/bounded-json.ts";
import {
  cleanupReserveStatus,
  combineRequestActivity,
  requestAssessment,
} from "../bucket-review/review.ts";
import { isStorageTarget } from "../oci-storage/contract.ts";
import type {
  NameRefreshDelivery,
  NameRefreshLedger,
  NameRefreshMode,
  NameRefreshProvider,
  NameRefreshResult,
  NameRefreshScope,
  NameRefreshStart,
  QualifyNameRefresh,
  ReadNameRefreshEvidence,
} from "./contract.ts";
import { nameRefreshResult } from "./replies.ts";

/** Admit explicit owner requests against current saved account and request evidence. */
export function bucketNameRefresh(
  scope: NameRefreshScope,
  evidence: ReadNameRefreshEvidence,
  ledger: NameRefreshLedger,
  provider: NameRefreshProvider,
) {
  if (
    !isStorageTarget(scope) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(scope.namespace) ||
    scope.tenancy !== ledger.scope.tenancy ||
    scope.region !== ledger.scope.region ||
    scope.namespace !== ledger.scope.namespace
  )
    throw Error("Invalid bucket name refresh scope");

  const target = Object.freeze({
    tenancy: scope.tenancy,
    region: scope.region,
    namespace: scope.namespace,
  });

  /** Apply the same saved evidence gates before admission and each provider dispatch. */
  const qualifies: QualifyNameRefresh = async (
    mode,
    now,
    activity,
    required,
  ) => {
    let source: Awaited<ReturnType<ReadNameRefreshEvidence>>;
    try {
      source = await untilAborted(AbortSignal.timeout(2500), () =>
        evidence(now),
      );
    } catch {
      return "evidence-unavailable";
    }
    if (
      source.target.tenancy !== target.tenancy ||
      source.target.region !== target.region ||
      source.target.namespace !== target.namespace
    )
      return "account-unverified";
    const current = combineRequestActivity(
      { ...source, bucket: null },
      activity,
    );
    const { accountVerified, accountUntil, requests } = requestAssessment(
      current,
      now,
    );
    if (!accountVerified) return "account-unverified";
    if (requests.status === "current") {
      if (requests.remaining < required) return "insufficient-headroom";
      return mode === "diagnostic"
        ? "diagnostic-headroom-known"
        : Date.parse(requests.expiresAt);
    }
    if (requests.status === "stale") return "headroom-stale";
    if (mode === "standard") return "headroom-unknown";
    if (
      activity.external === undefined &&
      activity.activeReserves.some(({ kind }) => kind === "cleanup")
    )
      return "cleanup-reserve-active";
    const cleanup = cleanupReserveStatus(current, now);
    if (cleanup === "active") return "cleanup-reserve-active";
    return cleanup === "unknown"
      ? "cleanup-unverified"
      : Math.min(accountUntil, cleanup);
  };

  return {
    /** Reject malformed identifiers before entering the shared ledger. */
    start(requestId: string, mode: NameRefreshMode): Promise<NameRefreshStart> {
      if (
        !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) ||
        (mode !== "standard" && mode !== "diagnostic")
      )
        return Promise.resolve({ kind: "rejected", reason: "invalid-request" });
      return ledger.start(requestId, mode, qualifies);
    },
    /** Read saved status and diagnostic eligibility without making a provider request. */
    status(id?: string) {
      return ledger.status(qualifies, id);
    },
    /** No provider call begins until the delivery and its dispatch are durable. */
    async deliver(delivery: string): Promise<NameRefreshDelivery> {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(delivery)) return "idle";
      const started = performance.now();
      const dispatch = await ledger.reserve(delivery, qualifies);
      if (typeof dispatch === "string") return dispatch;
      const remaining = Math.floor(
        dispatch.remainingMs - (performance.now() - started),
      );
      let result: NameRefreshResult;
      if (remaining <= 0)
        result = { kind: "incomplete", gap: "provider-timeout" };
      else {
        const signal = AbortSignal.timeout(remaining);
        try {
          const compartment = dispatch.compartment;
          const reply = await untilAborted(signal, () =>
            compartment === null
              ? provider.discover(target, signal)
              : provider.list(target, compartment, signal),
          );
          signal.throwIfAborted();
          result = nameRefreshResult(target, compartment, reply);
        } catch {
          result = {
            kind: "incomplete",
            gap: signal.aborted ? "provider-timeout" : "provider-failed",
          };
        }
      }
      return ledger.settle(dispatch, result, qualifies);
    },
    /** Only the latest fresh, complete attempt supplies per-name evidence. */
    observe(name: string) {
      if (!isBucketName(name)) throw Error("Invalid bucket name");
      return ledger.observe(name);
    },
  };
}
