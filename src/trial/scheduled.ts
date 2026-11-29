import { createHash } from "node:crypto";
import { boundedJson, requestBodySignal } from "../http/bounded-json.ts";

/** Fixed four-hour deployment window; run owns connection creation after admission. */
export interface ScheduledOptions {
  startedAt: number;
  expiresAt: number;
  now?: () => number;
  run: (delivery: string, scheduledAt: number) => Promise<unknown>;
}

/** Require concrete JSON objects at native envelope levels. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Neon must strip caller-supplied invocation headers at its authenticated trigger gateway. */
export function scheduledHandler(options: ScheduledOptions) {
  const clock = options.now ?? Date.now;
  return {
    /** Expiry is checked before parsing or invoking anything that can connect to a database. */
    async fetch(request: Request) {
      const now = clock();
      if (
        !Number.isFinite(now) ||
        !Number.isFinite(options.startedAt) ||
        options.expiresAt - options.startedAt !== 14400000 ||
        now < options.startedAt ||
        now >= options.expiresAt
      )
        return Response.json({ phase: "expired" });
      const url = new URL(request.url);
      if (
        request.method !== "POST" ||
        url.pathname !== "/scheduled" ||
        url.search
      )
        return new Response(null, { status: 404 });
      const id = request.headers.get("x-neon-trigger-invocation-id");
      if (!id || id.length > 256) return new Response(null, { status: 401 });
      let scheduledAt: number;
      try {
        const signal = requestBodySignal(request, options.expiresAt - now);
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
          throw Error();
        scheduledAt = Date.parse(body.data.scheduled_at);
        const acceptedAt = clock();
        if (!Number.isFinite(acceptedAt) || acceptedAt < options.startedAt)
          throw Error();
        if (acceptedAt >= options.expiresAt)
          return Response.json({ phase: "expired" });
        if (
          !Number.isFinite(scheduledAt) ||
          scheduledAt > now ||
          scheduledAt < options.startedAt ||
          acceptedAt - scheduledAt > 1200000
        )
          throw Error();
      } catch {
        if (clock() >= options.expiresAt)
          return Response.json({ phase: "expired" });
        return new Response(null, { status: 400 });
      }
      try {
        return Response.json({
          result: await options.run(
            createHash("sha256").update(id).digest("hex"),
            scheduledAt,
          ),
        });
      } catch {
        return Response.json(
          { error: "continuation-needs-reconciliation" },
          { status: 503 },
        );
      }
    },
  };
}
