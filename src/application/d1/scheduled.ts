import { createHash } from "node:crypto";
import { boundedJson, requestBodySignal } from "../../http/bounded-json.ts";
import type { D1ScheduledDelivery } from "./lifecycle.ts";
import { isD1FixtureTimestamp, isD1Uuid } from "./validation.ts";

const maxBodyBytes = 4096;

/** Pin a single preapproved operation to its exact Neon trigger outside the request. */
export interface D1ScheduleBinding {
  readonly operationId: string;
  readonly triggerId: string;
}

/** Validate the occurrence fields used for dispatch and ignore bounded retry history. */
function scheduledAt(body: unknown, invocation: string, triggerId: string) {
  if (
    !body ||
    typeof body !== "object" ||
    !("version" in body) ||
    body.version !== 1 ||
    !("invocation_id" in body) ||
    body.invocation_id !== invocation ||
    !("trigger" in body) ||
    !body.trigger ||
    typeof body.trigger !== "object" ||
    !("type" in body.trigger) ||
    body.trigger.type !== "schedule" ||
    !("id" in body.trigger) ||
    body.trigger.id !== triggerId ||
    !("data" in body) ||
    !body.data ||
    typeof body.data !== "object" ||
    !("scheduled_at" in body.data) ||
    typeof body.data.scheduled_at !== "string"
  )
    return;
  const utc = body.data.scheduled_at
    .replace(/(:\d{2})Z$/, "$1.000Z")
    .replace(
      /\.(\d{1,3})0*Z$/,
      (_, digits: string) => `.${digits.padEnd(3, "0")}Z`,
    );
  if (/^(?!0000)\d{4}-/.test(utc) && isD1FixtureTimestamp(utc)) return utc;
}

/** The Neon gateway must strip client-supplied invocation headers before forwarding. */
export function d1Schedule(
  { operationId, triggerId }: D1ScheduleBinding,
  runner: {
    deliver(id: string, delivery: D1ScheduledDelivery): Promise<void>;
  },
) {
  if (!isD1Uuid(operationId) || !triggerId || triggerId.length > 256)
    throw Error("Invalid D1 schedule binding");
  return {
    /** Admit only the fixed trigger route and reveal no operation or receipt details. */
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (request.method !== "POST" || url.href !== `${url.origin}/scheduled`)
        return new Response(null, { status: 404 });
      const invocation = request.headers.get("x-neon-trigger-invocation-id");
      if (!invocation || invocation.length > 256 || invocation.includes(","))
        return new Response(null, { status: 401 });
      const mediaType = request.headers.get("content-type")?.split(";", 1)[0];
      if (mediaType?.trim().toLowerCase() !== "application/json")
        return new Response(null, { status: 400 });
      let timestamp: string | undefined;
      try {
        const signal = requestBodySignal(request, 1000);
        timestamp = scheduledAt(
          await boundedJson(
            request.body,
            signal,
            maxBodyBytes,
            undefined,
            maxBodyBytes + 128,
          ),
          invocation,
          triggerId,
        );
        signal.throwIfAborted();
      } catch {
        return new Response(null, { status: 400 });
      }
      if (!timestamp) return new Response(null, { status: 400 });
      try {
        await runner.deliver(operationId, {
          hash: createHash("sha256").update(invocation).digest("hex"),
          scheduledAt: timestamp,
        });
        return new Response(null, { status: 204 });
      } catch {
        return new Response(null, { status: 503 });
      }
    },
  };
}
