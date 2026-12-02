import {
  decodeSetupOciClaim,
  decodeSetupOciLedgerStatus,
  type SetupOciBridgeCommand,
  type SetupOciOutcome,
  type SetupOciStep,
  setupOciVerificationPath,
} from "../../contracts/setup-oci-verification.js";
import type { OciAccessReason, OciCredential } from "../contracts/setup-oci.js";
import {
  OciAccessError,
  ociProvider,
  type SetupOciResponseReceipt,
} from "./setup-oci-provider.js";
import type { SetupOciCandidate } from "./setup-oci-storage.js";
import type { SetupProviderDatabase } from "./setup-provider-storage.js";
import {
  pinSetupTargetAuthority,
  type SetupTargetBindings,
  SetupTargetUnavailable,
  setupTargetTransport,
} from "./setup-target.js";

/** Only a configured verified origin can return a usable committed ledger decision. */
export function ociVerificationBridge(
  db: SetupProviderDatabase,
  env: SetupTargetBindings,
  signal: AbortSignal,
  upstream: typeof fetch,
) {
  const transport = setupTargetTransport(env, signal, upstream);

  /** Process a single bounded private request without automatic retries. */
  async function send(command: SetupOciBridgeCommand) {
    return (await transport.send(setupOciVerificationPath, "POST", command))
      .result;
  }

  return {
    send,
    /** Require the same D1 authority pin used by runtime readiness and Neon activation. */
    async status(candidate?: string) {
      const status = decodeSetupOciLedgerStatus(
        await send({ action: "status", ...(candidate && { candidate }) }),
      );
      if (!status) throw new SetupTargetUnavailable();
      const pin = await pinSetupTargetAuthority(
        db,
        transport.origin,
        status.authority,
      );
      return { status, pin };
    },
  };
}

/** A staged step either advanced, replayed an accepted result, or left the current status intact. */
type StepResult = { kind: "ok" | "stopped"; reason?: OciAccessReason };

/** No caller can issue a provider read without the unique committed permit for this step. */
export async function readOciVerification(
  bridge: ReturnType<typeof ociVerificationBridge>,
  command: Extract<SetupOciBridgeCommand, { action: "claim" }>,
  draft: SetupOciCandidate,
  credential: OciCredential,
  namespace: string,
  requestSignal: AbortSignal,
  upstream: typeof fetch,
  work: (
    provider: Awaited<ReturnType<typeof ociProvider>>,
    signal: AbortSignal,
  ) => Promise<void>,
): Promise<StepResult> {
  const start = performance.now();
  const claim = decodeSetupOciClaim(await bridge.send(command));
  if (!claim) throw new SetupTargetUnavailable();
  if (claim.kind === "replayed")
    return { kind: claim.outcome === "ok" ? "ok" : "stopped" };
  if (claim.kind !== "dispatch") return { kind: "stopped" };
  const { authority, window, attempt, step, compartment } = command;
  const identity = { authority, window, attempt };
  let receipt: SetupOciResponseReceipt | undefined;
  let outcome: SetupOciOutcome = "unknown";
  let reason: OciAccessReason | undefined;
  let complete = false;
  try {
    // Conservatively count the complete SQL round trip, including the private HTTP response.
    const deadline = start + claim.remainingMs;
    const remaining = Math.floor(deadline - performance.now());
    if (
      remaining <= 0 ||
      requestSignal.aborted ||
      claim.tenancy !== draft.tenancy ||
      claim.region !== draft.region ||
      claim.namespace !== namespace ||
      claim.compartment !== compartment ||
      claim.operation !==
        (step === "verify-buckets" ? "list-buckets" : "get-namespace")
    )
      throw new Error("OCI Setup permit unusable");
    const signal = AbortSignal.any([
      requestSignal,
      AbortSignal.timeout(remaining),
    ]);
    const provider = await ociProvider(
      credential,
      signal,
      deadline,
      upstream,
      (value) => {
        receipt = value;
      },
    );
    if (step !== "verify-buckets") {
      await provider.verifyNamespace(namespace);
      if (!receipt) throw new Error("Unqualified OCI namespace receipt");
      outcome = "ok";
    }
    await work(provider, signal);
    signal.throwIfAborted();
    if (performance.now() >= deadline)
      throw new Error("OCI Setup permit expired");
    if (receipt) {
      outcome = "ok";
      complete = true;
    }
  } catch (failure) {
    if (receipt && outcome !== "ok") outcome = "failed";
    reason =
      failure instanceof OciAccessError
        ? failure.reason
        : "provider-unavailable";
  }

  // A qualified namespace charge remains valid if a later bounded Identity read failed.
  // Seal first so a concurrent action cannot advance from that successful namespace receipt.
  if (!complete && outcome === "ok") {
    await bridge.send({ ...identity, action: "seal" });
  }
  const settlement = await bridge.send(
    await settlementCommand(identity, claim.receipt, outcome, receipt),
  );
  if (
    !settlement ||
    typeof settlement !== "object" ||
    !("kind" in settlement) ||
    settlement.kind !== "recorded"
  ) {
    // The local observed clock can be ahead of PostgreSQL. Fence this attempt and leave its debit uncertain.
    await bridge.send({ ...identity, action: "seal" });
    return { kind: "stopped", reason: "provider-unavailable" };
  }
  return complete
    ? { kind: "ok" }
    : { kind: "stopped", reason: reason ?? "provider-unavailable" };
}

/** Retain a digest of a qualified OCI request ID and no raw provider identifiers or payloads. */
async function settlementCommand(
  identity: Pick<
    Extract<SetupOciBridgeCommand, { action: "claim" }>,
    "authority" | "window" | "attempt"
  >,
  receipt: string,
  outcome: SetupOciOutcome,
  received: SetupOciResponseReceipt | undefined,
): Promise<Extract<SetupOciBridgeCommand, { action: "record" }>> {
  if (outcome === "unknown" || !received) {
    return {
      ...identity,
      action: "record",
      receipt,
      outcome: "unknown",
      chargedAt: null,
      receiptDigest: null,
    };
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(received.requestId),
  );
  const receiptDigest = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    ...identity,
    action: "record",
    receipt,
    outcome,
    chargedAt: received.chargedAt,
    receiptDigest,
  };
}

/** Map one use case to a single SQL dispatch slot without accepting a provider URL. */
export function ociVerificationClaim(
  identity: Pick<
    Extract<SetupOciBridgeCommand, { action: "claim" }>,
    "authority" | "window" | "attempt"
  >,
  step: SetupOciStep,
  compartment: string | null = null,
): Extract<SetupOciBridgeCommand, { action: "claim" }> {
  return { ...identity, action: "claim", step, compartment };
}
