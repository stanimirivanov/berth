import { validTimestamp } from "../../../contracts/history-fields.ts";
import type { BucketVerificationResult } from "../../../contracts/inventory.ts";
import { untilAborted } from "../../http/bounded-json.ts";
import {
  type BucketVerificationLedger,
  type BucketVerificationObserver,
  type BucketVerificationProof,
  matchesBucket,
  type QualifyBucketVerification,
} from "./contract.ts";

/** Issue one bounded provider read only after the reservation is durable. */
export function verifyBucket(
  ledger: BucketVerificationLedger,
  observe: BucketVerificationObserver,
  qualifies: QualifyBucketVerification,
) {
  return async (instance: string): Promise<BucketVerificationResult | null> => {
    const started = performance.now();
    const read = await ledger.begin(instance, qualifies);
    if (read === null) return null;
    const remaining = Math.floor(
      read.remainingMs - (performance.now() - started),
    );
    let proof: BucketVerificationProof = { kind: "verification-unavailable" };
    if (remaining > 0) {
      const signal = AbortSignal.timeout(remaining);
      try {
        proof = await untilAborted(signal, async () => {
          if (signal.aborted || performance.now() - started >= read.remainingMs)
            throw Error();
          const result = await observe(read.target, signal);
          if (
            result.kind !== "present" ||
            result.authority !== "authoritative" ||
            result.coverage !== "complete" ||
            !validTimestamp(result.observedAt)
          )
            return { kind: "verification-inconclusive" };
          if (!matchesBucket(result.observation, read.target, read.expectedId))
            return { kind: "verification-mismatch" };
          return {
            kind: "verified-present",
            providerId: result.observation.id,
            observedAt: result.observedAt,
          };
        });
      } catch {
        // The committed read remains accounted for after transport loss.
      }
    }
    return ledger.finish(read, proof);
  };
}
