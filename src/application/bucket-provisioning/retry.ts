import { untilAborted } from "../../http/bounded-json.ts";
import type { RetryAction } from "../retry/contract.ts";
import {
  type BucketCheck,
  type BucketProvider,
  type BucketRetryLedger,
  type BucketRetryProof,
  matchesBucket,
  type QualifyCreation,
} from "./contract.ts";

/** Reconcile through one bounded provider observation after its reservation commits. */
export function bucketRetryActions(
  ledger: BucketRetryLedger,
  provider: BucketProvider,
  qualifies: QualifyCreation,
): RetryAction {
  return async (action, operation, session) => {
    if (action === "status" || !session) return ledger.status(operation);
    const started = performance.now();
    const read = await ledger.begin(operation, session);
    if (read === null) return ledger.status(operation);
    const remaining = Math.floor(
      read.remainingMs - (performance.now() - started),
    );
    let proof: BucketRetryProof = { kind: "inconclusive" };
    if (remaining > 0) {
      const signal = AbortSignal.timeout(remaining);
      try {
        proof = await untilAborted(signal, async () => {
          if (performance.now() - started >= read.remainingMs) throw Error();
          const observed: BucketCheck = provider.inspect
            ? await provider.inspect(read.target, read.source, signal)
            : {
                kind: "present",
                observation: await provider.get(read.target, signal),
              };
          if (observed.kind === "present") {
            const { observation } = observed;
            return matchesBucket(observation, read.target, read.expectedId)
              ? {
                  kind: "present",
                  observation: {
                    ...read.target,
                    id: observation.id,
                    access: observation.access,
                    tier: observation.tier,
                  },
                }
              : { kind: "ownership-conflict" };
          }
          if (
            observed.kind === "create-cannot-complete" &&
            (observed.dispatch !== read.source || read.expectedId !== null)
          )
            return { kind: "source-mismatch" };
          return observed;
        });
      } catch {
        // The committed read remains charged after transport loss.
      }
    }
    return ledger.finish(operation, read, proof, qualifies);
  };
}
