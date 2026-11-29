import type { ExecutionSnapshot, Phase } from "./executor-store.ts";
import {
  isMutationAction,
  type LedgerJournal,
  type MutationAction,
} from "./ledger.ts";

/** Scheduler cadence and elapsed-time limits in milliseconds. */
export const timing = {
  cadenceMs: 900000,
  creationMs: 1800000,
  cleanupMs: 10800000,
  expiryMs: 14400000,
  invocationMs: 50000,
  deliveryMarginMs: 300000,
} as const;

/** Choose the eligible phase after applying the operation window and cleanup cutoffs. */
export function nextPhase(
  phase: Phase,
  start: number,
  now: number,
  cancelled: boolean,
): Phase | "expired" {
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(now) ||
    now < start ||
    now >= start + timing.expiryMs
  )
    return "expired";
  if (
    cancelled ||
    now >= start + timing.cleanupMs ||
    (now >= start + timing.creationMs &&
      (phase === "bucket" || phase === "object"))
  )
    return "cleanup";
  return phase;
}

/** Choose the phase using the refreshed checkpoint after reconciliation. */
export function phaseForSnapshot(
  snapshot: ExecutionSnapshot,
  start: number,
  now: number,
): Phase | "expired" {
  return nextPhase(
    snapshot.phase,
    start,
    now,
    snapshot.cleanup_requested ||
      snapshot.failed ||
      snapshot.trial.outcome === "needs-reconciliation",
  );
}

/** Attach each request's validated attempt action without changing its journal order. */
function journalRequests(journal: LedgerJournal) {
  const actions = new Map(
    journal.attempts.map(({ id, action }) => [id, action] as const),
  );
  return journal.requests.map(({ id, attempt, outcome }) => {
    const action = actions.get(attempt);
    if (!action) throw Error("Unresolved");
    return { id, attempt, outcome, action };
  });
}

/** An unresolved mutation to verify before the next phase can make progress. */
interface PendingMutation {
  id: string;
  attempt: string;
  action: MutationAction;
}

/** Plan recovery without authorizing settlement. The executor must obtain provider proof. */
export function planReconciliation(
  journal: LedgerJournal,
  bucketCheckpointed: boolean,
) {
  const interruptedReads: string[] = [];
  const pendingMutations: PendingMutation[] = [];
  const requests = journalRequests(journal);
  for (const { id, attempt, action, outcome } of requests) {
    if (outcome !== "unresolved") continue;
    if (isMutationAction(action))
      pendingMutations.push({ id, attempt, action });
    else interruptedReads.push(id);
  }
  const recoverBucket =
    !bucketCheckpointed &&
    requests.some(
      ({ action, outcome }) =>
        action === "create_bucket" && outcome !== "rejected",
    );
  return { interruptedReads, recoverBucket, pendingMutations };
}

/** A settled delete may still need a verified absence observation after a crash. */
export function successfulBucketDelete(journal: LedgerJournal) {
  return journalRequests(journal).find(
    ({ action, outcome }) =>
      action === "delete_bucket" && outcome === "succeeded",
  )?.id;
}
