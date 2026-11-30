import type {
  D1Allowance,
  D1CreateReceipt,
  D1DatabaseIdentity,
  D1Management,
  D1OwnedReceipt,
  D1RequestKind,
  D1Scope,
} from "./contract.ts";
import { isD1FixtureTimestamp, isD1Uuid } from "./validation.ts";

/** One owner decision for the fixture, with a fixed execution window and request budget. */
interface Approval {
  readonly id: string;
  readonly opensAt: string;
  readonly closesAt: string;
  readonly requestLimit: number;
}

/** Approve CREATE for one intended account and name with a reviewed Free-plan finding. */
export interface D1ProvisioningApproval extends Approval {
  readonly accountId: string;
  readonly name: string;
  readonly allowance: D1Allowance;
}

/** An auditable check that the exact unbound database is empty and remains write-excluded. */
export interface D1FixtureEmptiness {
  readonly source: "synthetic-fixture";
  readonly target: D1DatabaseIdentity;
  readonly observedAt: string;
  readonly writeExcludedUntil: string;
  readonly empty: true;
  readonly writeExcluded: true;
}

/** Authorize teardown separately from CREATE and bind it to the saved instance and owned UUID. */
export interface D1TeardownApproval extends Approval {
  readonly instanceId: string;
  readonly proof: D1FixtureEmptiness;
}

/** An attested Neon occurrence, identified by its SHA-256 digest and canonical UTC date. */
export interface D1ScheduledDelivery {
  readonly hash: string;
  readonly scheduledAt: string;
}

/** A durable execution epoch issued from the database clock before the adapter is invoked. */
export interface D1Claim {
  readonly id: string;
  readonly dispatchId: string;
  readonly remainingMilliseconds: number;
  readonly scope: D1Scope;
  readonly action:
    | { kind: "create"; allowance: D1Allowance }
    | { kind: "delete"; ownership: D1OwnedReceipt; proof: D1FixtureEmptiness }
    | {
        kind: "verify-delete";
        instanceId: string;
        ownership: D1OwnedReceipt;
        proof: D1FixtureEmptiness;
      };
}

/** Each entry represents one charged possible send, including a lost response. */
export interface D1ReservedRequest {
  readonly kind: D1RequestKind | "reconcile-get";
  readonly reservedAt: string;
}

/** Positive independent confirmation sourced exclusively from the synthetic fixture. */
export interface D1CorrelatedCreation {
  readonly source: "synthetic-correlated-create";
  readonly operationId: string;
  readonly dispatchId: string;
  readonly evidenceId: string;
  readonly observedAt: string;
  readonly target: D1DatabaseIdentity;
}

/** A separately authenticated fixture source supplies dispatch correlation. Cloudflare Audit is unqualified. */
interface D1FixtureCreateCorrelation {
  read(operation: {
    readonly id: string;
    readonly dispatchId: string;
    readonly accountId: string;
    readonly name: string;
  }): Promise<unknown>;
}

/** A later authenticated account listing paired with an exact deletion acknowledgment. */
export type D1OwnerRemovalEvidence = {
  readonly source: "synthetic-owner-cleanup";
  readonly teardownId: string;
  readonly instanceId: string;
  readonly listing: {
    readonly kind: "complete";
    readonly scope: "unfiltered-account";
    readonly authenticated: true;
    readonly accountId: string;
    readonly observedAt: string;
    readonly databases: readonly D1DatabaseIdentity[];
  };
} & (
  | {
      readonly ownerApproval: Approval & { readonly proof: D1FixtureEmptiness };
      readonly acknowledgment: {
        readonly kind: "owner-delete-acknowledged";
        readonly id: string;
        readonly observedAt: string;
        readonly target: D1DatabaseIdentity;
      };
    }
  | {
      readonly ownerApproval: Approval & { readonly requestLimit: 1 };
      readonly acknowledgment: {
        readonly kind: "retained-hosted-ack";
        readonly dispatchId: string;
        readonly observedAt: string;
        readonly target: D1DatabaseIdentity;
      };
    }
);

/** Independent intake accepts only a removal evidence submission through its separate database capability. */
export interface D1OwnerEvidenceIntake {
  recordRemoval(
    evidence: unknown,
  ): Promise<"recorded" | "already-recorded" | "rejected">;
}

/** The hosted result can survive independent evidence that resolves Inventory. */
type Outcome = "active" | "succeeded" | "failed" | "needs-reconciliation";

/** Operation History keeps the separate approvals, their outcomes and dated evidence. */
export interface D1History {
  readonly id: string;
  readonly instanceId: string;
  readonly action: "create" | "delete";
  readonly accountId: string;
  readonly name: string;
  readonly opensAt: string;
  readonly closesAt: string;
  readonly requestLimit: number;
  readonly requests: readonly D1ReservedRequest[];
  readonly authorizedAt: string;
  readonly dispatchId: string | null;
  readonly outcome: Outcome;
  readonly reason: string | null;
  readonly needsAttention: boolean;
  readonly settledAt: string | null;
  readonly hostedDeletionAcknowledgedAt: string | null;
  readonly ownership: D1OwnedReceipt | null;
  readonly createEvidence: D1CorrelatedCreation | null;
  readonly emptiness: D1FixtureEmptiness | null;
  readonly ownerRemoval: D1OwnerRemovalEvidence | null;
}

/** Inventory follows the stable instance even before an unresolved CREATE has an owned UUID. */
export interface D1InventoryEntry {
  readonly instanceId: string;
  readonly presence: "verified" | "uncertain";
  readonly target: Omit<D1DatabaseIdentity, "uuid"> & {
    readonly uuid: string | null;
  };
}

/** Only the owning use case may request a hosted settlement for its current epoch. */
export interface D1Settlement {
  readonly outcome: Exclude<Outcome, "active">;
  readonly reason: string;
  readonly ownership?: D1CreateReceipt;
}

/** Delivery uses a preapproved operation and durably charges each provider request. */
export interface D1DeliveryLedger {
  begin(id: string, delivery?: D1ScheduledDelivery): Promise<D1Claim | null>;
  reserve(
    claim: Pick<D1Claim, "id" | "dispatchId">,
    kind: D1ReservedRequest["kind"],
  ): Promise<boolean>;
  acknowledgeDelete(claim: D1Claim): Promise<boolean>;
  settle(claim: D1Claim, result: D1Settlement): Promise<void>;
}

/** The fixture also opens approvals, reconciles CREATE, and reads the full projections. */
export interface D1LifecycleLedger extends D1DeliveryLedger {
  authorizeProvisioning(approval: D1ProvisioningApproval): Promise<boolean>;
  authorizeTeardown(approval: D1TeardownApproval): Promise<boolean>;
  confirmCreation(proof: D1CorrelatedCreation): Promise<boolean>;
  history(id: string): Promise<D1History | null>;
  inventory(): Promise<readonly D1InventoryEntry[]>;
}

/** Compose the fixture lifecycle using a scoped provider and a durable application ledger. */
export function d1Lifecycle(
  ledger: D1LifecycleLedger,
  provider: D1Management,
  correlation?: D1FixtureCreateCorrelation,
) {
  return {
    approveProvisioning: (approval: D1ProvisioningApproval) =>
      ledger.authorizeProvisioning(approval),
    approveTeardown: (approval: D1TeardownApproval) =>
      ledger.authorizeTeardown(approval),
    history: (id: string) => ledger.history(id),
    inventory: () => ledger.inventory(),
    ...d1Delivery(ledger, provider),

    /** Resolve possible CREATE using independent positive correlation and a charged exact-UUID GET. */
    async reconcileCreation(id: string): Promise<boolean> {
      if (!correlation) return false;
      const history = await ledger.history(id);
      if (
        history?.action !== "create" ||
        history.outcome !== "needs-reconciliation" ||
        !history.dispatchId ||
        history.requests.length >= history.requestLimit
      )
        return false;

      const dispatch = {
        id,
        dispatchId: history.dispatchId,
        accountId: history.accountId,
        name: history.name,
      };
      const reservedAt = history.requests.find(
        ({ kind }) => kind === "create",
      )?.reservedAt;
      if (!reservedAt) return false;
      const proof = decodeCorrelatedCreation(
        await correlation.read(dispatch),
        dispatch,
        reservedAt,
      );
      if (!proof) return false;

      const reading = await provider.get(
        { ...proof.target, source: proof.source },
        AbortSignal.timeout(5000),
        (kind) =>
          kind === "get"
            ? ledger.reserve(dispatch, "reconcile-get")
            : Promise.resolve(false),
      );
      return reading.kind === "present" && ledger.confirmCreation(proof);
    },
  };
}

/** Bind a provider to the account and name returned by an approved operation claim. */
export type D1ManagementForScope = (scope: D1Scope) => D1Management;

/** Use only the execution capability to retain every possible send before dispatch. */
export function d1Delivery(
  ledger: D1DeliveryLedger,
  management: D1Management | D1ManagementForScope,
) {
  return {
    /** Claim the operation before invoking the provider and using its original request budget. */
    async deliver(id: string, delivery?: D1ScheduledDelivery): Promise<void> {
      const startedAt = performance.now();
      const claim = await ledger.begin(id, delivery);
      if (!claim) return;
      const remaining =
        claim.remainingMilliseconds - Math.ceil(performance.now() - startedAt);
      if (remaining <= 0) return;

      const signal = AbortSignal.timeout(remaining);
      const deadline = performance.now() + remaining;
      const provider =
        typeof management === "function" ? management(claim.scope) : management;
      const reserve = async (kind: D1RequestKind) =>
        performance.now() < deadline &&
        (await ledger.reserve(claim, kind)) &&
        performance.now() < deadline;
      if (claim.action.kind === "create") {
        const result = await provider.create(
          claim.action.allowance,
          signal,
          reserve,
        );
        await ledger.settle(
          claim,
          result.kind === "created"
            ? {
                outcome: "succeeded",
                reason: result.kind,
                ownership: result.receipt,
              }
            : {
                outcome:
                  result.kind === "uncertain"
                    ? "needs-reconciliation"
                    : "failed",
                reason: result.reason,
              },
        );
        return;
      }

      const { ownership } = claim.action;
      if (claim.action.kind === "delete") {
        const removal = await provider.remove(
          ownership,
          claim.action.proof,
          signal,
          reserve,
        );
        if (removal.kind !== "delete-acknowledged") {
          await ledger.settle(claim, {
            outcome: "needs-reconciliation",
            reason: "reason" in removal ? removal.reason : removal.kind,
          });
          return;
        }
        if (!(await ledger.acknowledgeDelete(claim))) return;
      }
      // Only the caller that reserves the final listing can settle its result.
      let listingReserved = false;
      const reading = await provider.inventory(signal, async (kind) => {
        listingReserved = kind === "inventory" && (await reserve(kind));
        return listingReserved;
      });
      if (!listingReserved) return;
      const verified =
        reading.kind === "complete" &&
        reading.accountId === ownership.accountId &&
        reading.databases.every(
          (database) =>
            database.accountId === ownership.accountId &&
            database.uuid !== ownership.uuid,
        );
      await ledger.settle(
        claim,
        verified
          ? { outcome: "succeeded", reason: "verified-removal" }
          : { outcome: "needs-reconciliation", reason: "removal-unverified" },
      );
    },
  };
}

/** Treat malformed, stale, foreign and inconclusive fixture evidence as an unresolved CREATE. */
function decodeCorrelatedCreation(
  value: unknown,
  dispatch: Parameters<D1FixtureCreateCorrelation["read"]>[0],
  reservedAt: string,
): D1CorrelatedCreation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { source, operationId, dispatchId, evidenceId, observedAt, target } =
    value as Partial<D1CorrelatedCreation>;
  if (
    source !== "synthetic-correlated-create" ||
    operationId !== dispatch.id ||
    dispatchId !== dispatch.dispatchId ||
    !isD1Uuid(evidenceId) ||
    !isD1FixtureTimestamp(observedAt) ||
    observedAt < reservedAt ||
    Date.parse(observedAt) > Date.now() ||
    target?.accountId !== dispatch.accountId ||
    target.name !== dispatch.name ||
    !isD1Uuid(target.uuid)
  )
    return undefined;
  return {
    source,
    operationId,
    dispatchId,
    evidenceId,
    observedAt,
    target: {
      accountId: target.accountId,
      name: target.name,
      uuid: target.uuid,
    },
  };
}
