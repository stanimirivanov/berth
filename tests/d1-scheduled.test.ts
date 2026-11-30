import assert from "node:assert/strict";
import test from "node:test";
import { d1Schedule } from "../src/application/d1/scheduled.ts";

const binding = {
  operationId: "22222222-2222-4222-8222-222222222222",
  triggerId: "trigger-fixture",
};
const invocation = "delivery-1";
const envelope = JSON.stringify({
  version: 1,
  invocation_id: invocation,
  trigger: { type: "schedule", id: binding.triggerId },
  data: { scheduled_at: "2026-11-30T20:03:00Z" },
});

function delivery(body: BodyInit, contentType = "application/json") {
  return new Request("https://function.test/scheduled", {
    method: "POST",
    headers: {
      "content-type": contentType,
      "x-neon-trigger-invocation-id": invocation,
    },
    body,
    duplex: "half",
  } as RequestInit);
}

/** Feed one byte per read so network fragmentation exercises the whole body limit. */
function fragmentedDelivery(size: number) {
  const bytes = new TextEncoder().encode(envelope.padEnd(size));
  let offset = 0;
  return delivery(
    new ReadableStream<Uint8Array>({
      pull(stream) {
        if (offset === bytes.length) {
          stream.close();
          return;
        }
        stream.enqueue(bytes.subarray(offset, offset + 1));
        offset++;
      },
    }),
  );
}

test("D1 native scheduling admits a parameterized JSON media type", async () => {
  let dispatched = 0;
  const host = d1Schedule(binding, {
    async deliver() {
      dispatched++;
    },
  });
  assert.equal(
    (await host.fetch(delivery(envelope, "application/jsonx; charset=utf-8")))
      .status,
    400,
  );
  assert.equal(
    (await host.fetch(delivery(envelope, "Application/JSON; charset=utf-8")))
      .status,
    204,
  );
  assert.equal(dispatched, 1);
});

test("D1 native scheduling accepts a fragmented 4 KiB body and rejects an extra byte", async () => {
  let dispatched = 0;
  const host = d1Schedule(binding, {
    async deliver() {
      dispatched++;
    },
  });
  assert.equal((await host.fetch(fragmentedDelivery(4097))).status, 400);
  assert.equal((await host.fetch(fragmentedDelivery(4096))).status, 204);
  assert.equal(dispatched, 1);
});
