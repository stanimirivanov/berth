import { boundedJson, requestBodySignal } from "../http/bounded-json.ts";

/** Native envelope objects exclude arrays and null. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read one bounded native Neon delivery. The caller authenticates the gateway header
 * and owns the deployment-window and schedule-freshness checks. Body read failures
 * throw, while a decoded envelope that does not attest the header returns undefined.
 */
export async function readScheduleEnvelope(
  request: Request,
  id: string,
  remainingMs: number,
) {
  const signal = requestBodySignal(request, remainingMs);
  const body = await boundedJson(
    request.body,
    signal,
    4096,
    undefined,
    4096 + 128,
  );
  signal.throwIfAborted();
  if (
    !isRecord(body) ||
    body.version !== 1 ||
    body.invocation_id !== id ||
    !isRecord(body.trigger) ||
    body.trigger.type !== "schedule" ||
    typeof body.trigger.id !== "string" ||
    !body.trigger.id ||
    body.trigger.id.length > 256 ||
    !isRecord(body.data) ||
    typeof body.data.scheduled_at !== "string"
  )
    return;
  const timestamp = body.data.scheduled_at;
  const scheduledAt = Date.parse(timestamp);
  if (Number.isFinite(scheduledAt)) return { timestamp, scheduledAt };
}
