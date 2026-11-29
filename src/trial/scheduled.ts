import { createHash } from "node:crypto";
import { readScheduleEnvelope } from "./schedule-envelope.ts";

/** Fixed four-hour deployment window; run owns connection creation after admission. */
export interface ScheduledOptions {
  startedAt: number;
  expiresAt: number;
  now?: () => number;
  run: (delivery: string, scheduledAt: number) => Promise<unknown>;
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
        const envelope = await readScheduleEnvelope(
          request,
          id,
          options.expiresAt - now,
        );
        if (!envelope) throw Error();
        scheduledAt = envelope.scheduledAt;
        const acceptedAt = clock();
        request.signal.throwIfAborted();
        if (!Number.isFinite(acceptedAt) || acceptedAt < options.startedAt)
          throw Error();
        if (acceptedAt >= options.expiresAt)
          return Response.json({ phase: "expired" });
        if (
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
