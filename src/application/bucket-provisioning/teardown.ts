import type { BucketApproval } from "../../../contracts/bucket-review.ts";
import {
  type BucketTeardownPlan,
  isTeardownRevision,
} from "../../../contracts/bucket-teardown.ts";
import {
  type BucketTeardownState,
  validTimestamp,
} from "../../../contracts/history-fields.ts";
import { untilAborted } from "../../http/bounded-json.ts";
import {
  type BucketObservation,
  type BucketTarget,
  matchesBucket,
} from "./contract.ts";

import {
  isTeardownRequestId,
  type TeardownProviderReceipt,
} from "./owner-teardown-evidence.ts";

/** Fixed order: check exact identity and three inventories before refreshing the conditional revision. */
export const teardownSteps = [
  "identity",
  "objects",
  "versions",
  "uploads",
  "revision",
  "delete",
  "absence",
] as const;

/** No request may skip an emptiness category or perform a second DELETE. */
export type TeardownStep = (typeof teardownSteps)[number];

/** One bounded response from the exact configured scope, normalized at the provider boundary. */
export type TeardownObservation =
  | { kind: "identified"; bucket: BucketObservation; revision: string }
  | { kind: "empty" | "nonempty" | "incomplete" }
  | { kind: "rejected" | "changed" }
  | { kind: "deleted"; receipt: TeardownProviderReceipt }
  | {
      kind: "absent";
      target: BucketTarget;
      providerId: string;
      revision: string;
      receipt: TeardownProviderReceipt;
    };

/** Issue one provider call per reservation. An unknown outcome must reject the promise. */
export type TeardownProvider = (
  step: TeardownStep,
  target: BucketTarget,
  providerId: string,
  revision: string | null,
  signal: AbortSignal,
) => Promise<TeardownObservation>;

/** The coupled lease and exact identity survive only for the fixed invocation window. */
export interface TeardownClaim {
  operation: string;
  lease: string;
  target: BucketTarget;
  providerId: string;
}

/** Result is independent of a process lifetime and safe to retain in History. */
export interface TeardownProof {
  state: BucketTeardownState;
  received: boolean;
  revision?: string;
  receipt?: TeardownProviderReceipt;
}

/** Own exact review, one-shot dispatch reservations and the dated settlement boundary. */
export interface BucketTeardownLedger {
  review(instance: string): Promise<BucketTeardownPlan | null>;
  approve(id: string): Promise<BucketApproval | null>;
  claim(delivery: string): Promise<TeardownClaim | null>;
  reserve(claim: TeardownClaim, step: TeardownStep): Promise<number | null>;
  settle(
    claim: TeardownClaim,
    step: TeardownStep,
    proof: TeardownProof,
  ): Promise<boolean>;
}

const contentBlockers = {
  objects: "objects-present",
  versions: "versions-present",
  uploads: "uploads-present",
} as const;

/** Accept only a dated provider reference for the expected response status. */
function hasReceipt(
  receipt: TeardownProviderReceipt | undefined,
  status: 200 | 204,
) {
  return (
    receipt?.status === status &&
    isTeardownRequestId(receipt.requestId) &&
    validTimestamp(receipt.observedAt)
  );
}

/** Release no write authority without exact identity and typed complete responses. */
function evaluate(
  claim: TeardownClaim,
  step: TeardownStep,
  revision: string | null,
  observation: TeardownObservation | null,
  deletion: TeardownProviderReceipt | undefined,
): TeardownProof {
  const received = observation !== null;
  if (step === "identity" || step === "revision") {
    if (
      observation?.kind === "identified" &&
      isTeardownRevision(observation.revision) &&
      matchesBucket(observation.bucket, claim.target, claim.providerId)
    ) {
      if (step === "identity")
        return { state: "checking", revision: observation.revision, received };
      if (observation.revision === revision)
        return { state: "checking", received };
    }
    return {
      state: received ? "identity-changed" : "inspection-inconclusive",
      received,
    };
  }
  if (step === "delete") {
    const kind = observation?.kind;
    if (observation?.kind === "deleted" && hasReceipt(observation.receipt, 204))
      return { state: "verifying", received, receipt: observation.receipt };
    if (kind === "changed") return { state: "identity-changed", received };
    if (kind === "rejected") return { state: "provider-rejected", received };
    return { state: "removal-unconfirmed", received };
  }
  if (step === "absence") {
    const absent =
      observation?.kind === "absent" &&
      observation.providerId === claim.providerId &&
      observation.revision === revision &&
      hasReceipt(observation.receipt, 200) &&
      deletion !== undefined &&
      deletion.requestId !== observation.receipt.requestId &&
      Date.parse(deletion.observedAt) <=
        Date.parse(observation.receipt.observedAt) &&
      Object.keys(claim.target).every((key) => {
        const field = key as keyof BucketTarget;
        return observation.target[field] === claim.target[field];
      });
    return absent
      ? { state: "removed", received, receipt: observation.receipt }
      : { state: "removal-unconfirmed", received };
  }
  return {
    state:
      observation?.kind === "empty"
        ? "checking"
        : observation?.kind === "nonempty"
          ? contentBlockers[step]
          : "inspection-inconclusive",
    received,
  };
}

/** Use one short claim and fresh checks. A crashed claim can never reissue DELETE. */
export async function runBucketTeardown(
  ledger: BucketTeardownLedger,
  provider: TeardownProvider,
  delivery: string,
): Promise<BucketTeardownState | null> {
  const claim = await ledger.claim(delivery);
  if (!claim) return null;
  let revision: string | null = null;
  let deletion: TeardownProviderReceipt | undefined;
  for (const step of teardownSteps) {
    const started = performance.now();
    const reservedMs = await ledger.reserve(claim, step);
    if (reservedMs === null) return "removal-unconfirmed";
    const remainingMs = Math.floor(reservedMs - (performance.now() - started));
    let observation: TeardownObservation | null = null;
    if (remainingMs > 0) {
      const signal = AbortSignal.timeout(remainingMs);
      try {
        observation = await untilAborted(signal, () => {
          if (signal.aborted || performance.now() - started >= reservedMs)
            throw Error();
          return provider(
            step,
            claim.target,
            claim.providerId,
            revision,
            signal,
          );
        });
      } catch {
        // A committed request stays charged even when the provider does not reply.
      }
    }
    const proof = evaluate(claim, step, revision, observation, deletion);
    if (!(await ledger.settle(claim, step, proof)))
      return "removal-unconfirmed";
    revision = proof.revision ?? revision;
    if (proof.state === "verifying") deletion = proof.receipt;
    if (proof.state !== "checking" && proof.state !== "verifying")
      return proof.state;
  }
  return "removal-unconfirmed";
}
