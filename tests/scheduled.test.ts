import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { scheduledHandler } from "../src/trial/scheduled.ts";

const start = Date.parse("2026-11-13T10:00:00Z");

function delivery(at = start, id = "delivery-1") {
  return new Request("https://trial.invalid/scheduled", {
    method: "POST",
    headers: { "x-neon-trigger-invocation-id": id },
    body: JSON.stringify({
      version: 1,
      invocation_id: id,
      trigger: { id: "schedule", type: "schedule" },
      data: { scheduled_at: new Date(at).toISOString() },
    }),
  });
}

test("expired scheduled deliveries never open database or cloud connections", async () => {
  let calls = 0;
  const handler = scheduledHandler({
    startedAt: start,
    expiresAt: start + 14400000,
    now: () => start + 14400000,
    run: async () => {
      calls++;
      return "done";
    },
  });
  assert.equal((await handler.fetch(delivery())).status, 200);
  assert.equal(calls, 0);
});
test("only attested bounded recent scheduled envelopes reach continuation", async () => {
  let calls = 0;
  const handler = scheduledHandler({
    startedAt: start,
    expiresAt: start + 14400000,
    now: () => start + 900000,
    run: async () => {
      calls++;
      return "object";
    },
  });
  assert.equal(
    (
      await handler.fetch(
        new Request("https://trial.invalid/scheduled", { method: "POST" }),
      )
    ).status,
    401,
  );
  assert.equal((await handler.fetch(delivery(start + 900000))).status, 200);
  assert.equal(calls, 1);
  assert.equal((await handler.fetch(delivery(start + 900001))).status, 400);
  assert.equal((await handler.fetch(delivery(start - 900000))).status, 400);
  assert.equal(calls, 1);
});

test("a native scheduled delivery requires one timestamp string", async () => {
  const handler = scheduledHandler({
    startedAt: start,
    expiresAt: start + 14400000,
    now: () => start,
    run: async () => assert.fail("invalid envelope started continuation"),
  });
  const response = await handler.fetch(
    new Request("https://trial.invalid/scheduled", {
      method: "POST",
      headers: { "x-neon-trigger-invocation-id": "delivery-1" },
      body: JSON.stringify({
        version: 1,
        invocation_id: "delivery-1",
        trigger: { id: "schedule", type: "schedule" },
        data: { scheduled_at: [new Date(start).toISOString()] },
      }),
    }),
  );
  assert.equal(response.status, 400);
});

test("abort bounds an unfinished scheduled body even while stream cancellation stalls", async () => {
  const controller = new AbortController();
  const cancelled = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled.resolve();
      return new Promise(() => {});
    },
  });
  const request = new Request("https://trial.invalid/scheduled", {
    method: "POST",
    headers: { "x-neon-trigger-invocation-id": "delivery-1" },
    body,
    duplex: "half",
    signal: controller.signal,
  } as RequestInit);
  const handler = scheduledHandler({
    startedAt: start,
    expiresAt: start + 14400000,
    now: () => start,
    run: async () => assert.fail("aborted envelope started continuation"),
  });
  const pending = handler.fetch(request);
  controller.abort();
  const status = await Promise.race([
    pending.then((response) => response.status),
    delay(100, "waiting for EOF"),
  ]);
  assert.equal(status, 400);
  await cancelled.promise;
  assert.equal(body.locked, false);
});

test("schedule ingress expires while slowly delivered bytes still lack EOF", async (t) => {
  const expiresAt = start + 14400000;
  const scheduledAt = expiresAt - 40;
  const encoded = new TextEncoder().encode(await delivery(scheduledAt).text());
  const delivered = Promise.withResolvers<void>();
  const deadline = new AbortController();
  let now = scheduledAt;
  let readDeadline: number | undefined;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    readDeadline = ms;
    return deadline.signal;
  });
  let reads = 0;
  const streamed = new ReadableStream<Uint8Array>(
    {
      async pull(stream) {
        reads++;
        if (reads === 1) stream.enqueue(encoded.subarray(0, 20));
        if (reads === 2) {
          await delay(5);
          stream.enqueue(encoded.subarray(20));
          delivered.resolve();
        }
      },
      cancel: () => new Promise(() => {}),
    },
    { highWaterMark: 0 },
  );
  const request = new Request("https://trial.invalid/scheduled", {
    method: "POST",
    headers: { "x-neon-trigger-invocation-id": "delivery-1" },
    body: streamed,
    duplex: "half",
  } as RequestInit);
  const handler = scheduledHandler({
    startedAt: start,
    expiresAt,
    now: () => now,
    run: async () => assert.fail("unfinished delivery started continuation"),
  });
  const pending = handler.fetch(request);
  await delivered.promise;
  assert.equal(readDeadline, 40);
  now = expiresAt;
  deadline.abort();
  const result = await Promise.race([
    pending.then((response) => response.json()),
    delay(100, "waiting for EOF"),
  ]);
  assert.deepEqual(result, { phase: "expired" });
  assert.equal(streamed.locked, false);
});
