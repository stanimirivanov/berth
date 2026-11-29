import { createHash } from "node:crypto";
import { isBucketId } from "../../../contracts/oci-bucket-identity.ts";
import {
  boundedJson,
  requestBodySignal,
  untilAborted,
} from "../../http/bounded-json.ts";
import {
  type BucketObservation,
  type BucketProvider,
  type BucketReservation,
  type ProvisioningStore,
  privateStandardBucket,
  type QualifyCreation,
} from "./contract.ts";

/** A response must identify our provisioned resource and independently verify its configuration. */
function matches(
  observation: BucketObservation,
  request: BucketReservation,
): boolean {
  const { target, expectedId } = request;
  return (
    isBucketId(observation?.id) &&
    (expectedId === null || observation.id === expectedId) &&
    observation.tenancy === target.tenancy &&
    observation.region === target.region &&
    observation.compartment === target.compartment &&
    observation.namespace === target.namespace &&
    observation.name === target.name &&
    observation.instance === target.instance &&
    observation.access === privateStandardBucket.access &&
    observation.tier === privateStandardBucket.tier
  );
}

/** Verify one fixed gateway schedule. A deployment must attest the invocation header. */
async function readDelivery(
  request: Request,
  invocation: string,
  trigger: string,
) {
  const value = await boundedJson(
    request.body,
    requestBodySignal(request, 1000),
    4096,
  );
  if (
    value === null ||
    typeof value !== "object" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("invocation_id" in value) ||
    value.invocation_id !== invocation ||
    !("trigger" in value) ||
    !value.trigger ||
    typeof value.trigger !== "object" ||
    !("type" in value.trigger) ||
    value.trigger.type !== "schedule" ||
    !("id" in value.trigger) ||
    value.trigger.id !== trigger ||
    !("data" in value) ||
    !value.data ||
    typeof value.data !== "object" ||
    !("scheduled_at" in value.data) ||
    typeof value.data.scheduled_at !== "string"
  )
    throw Error("Invalid bucket schedule");
  const stamp = Date.parse(value.data.scheduled_at);
  const now = Date.now();
  if (!Number.isFinite(stamp) || stamp > now || now - stamp > 300_000)
    throw Error("Outdated bucket schedule");
  return createHash("sha256").update(invocation).digest("hex");
}

/** Keep hosted delivery independent of owner access. Each accepted delivery reserves at most one request. */
export function bucketProvisioningSchedule(
  trigger: string,
  store: ProvisioningStore,
  provider: BucketProvider,
  qualifies: QualifyCreation,
) {
  /** Release the commit lock before a stalled saved read can block owner cancellation. */
  const checkEvidence: QualifyCreation = async (plan, now, activity) => {
    try {
      return await untilAborted(AbortSignal.timeout(2_500), () =>
        qualifies(plan, now, activity),
      );
    } catch {
      return { kind: "waiting" };
    }
  };

  return {
    /** Admit a gateway-attested schedule and return only its bounded progress classification. */
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (
        request.method !== "POST" ||
        url.pathname !== "/scheduled" ||
        url.search
      )
        return new Response(null, { status: 404 });
      const invocation = request.headers.get("x-neon-trigger-invocation-id");
      if (!trigger || !invocation || invocation.length > 256)
        return new Response(null, { status: 401 });
      let delivery: string;
      try {
        delivery = await readDelivery(request, invocation, trigger);
      } catch {
        return new Response(null, { status: 400 });
      }
      try {
        const claim = await store.claim(delivery);
        if (claim === null) return Response.json({ phase: "idle" });
        const started = performance.now();
        const reserved = await store.reserve(claim, checkEvidence);
        if (reserved === null) return Response.json({ phase: "idle" });
        const remaining = Math.floor(
          reserved.remainingMs - (performance.now() - started),
        );
        let observation: BucketObservation | null = null;
        if (remaining > 0) {
          const signal = AbortSignal.timeout(remaining);
          try {
            const result = await untilAborted(signal, () => {
              if (performance.now() - started >= reserved.remainingMs)
                throw Error();
              return reserved.action === "create"
                ? provider.create(
                    reserved.target,
                    privateStandardBucket,
                    signal,
                  )
                : provider.get(reserved.target, signal);
            });
            if (matches(result, reserved))
              observation = {
                ...reserved.target,
                ...privateStandardBucket,
                id: result.id,
              };
          } catch {
            // The reservation stays charged and the possible mutation is never replayed.
          }
        }
        const settled = await store.settle(claim, reserved, observation);
        return Response.json({
          phase:
            !settled || observation === null
              ? "needs-reconciliation"
              : reserved.action === "create"
                ? "created"
                : "verified",
        });
      } catch {
        return Response.json(
          { error: "bucket-schedule-unavailable" },
          { status: 503 },
        );
      }
    },
  };
}
