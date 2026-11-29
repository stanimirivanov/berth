import assert from "node:assert/strict";
import test from "node:test";
import { readMetric, usageQuery } from "../src/providers/oci/usage.ts";

const uploadedAt = Date.parse("2026-11-14T00:10:00Z"),
  now = uploadedAt + 7200000;
const target = {
  bucketId: "ocid1.bucket.oc1..fixture",
  bucket: "berth-fixture",
  compartment: "ocid1.compartment.oc1..fixture",
  uploadedAt,
};

function stream(name = "StoredBytes", value = 1048576, at = now - 600000) {
  return [
    {
      namespace: "oci_objectstorage",
      name,
      compartmentId: target.compartment,
      dimensions: {
        resourceID: target.bucketId,
        resourceDisplayName: target.bucket,
        ...(name === "AllRequests" ? {} : { tier: "Standard" }),
      },
      aggregatedDatapoints: [{ timestamp: new Date(at).toISOString(), value }],
    },
  ];
}

test("bucket metric queries select only the owned resource and fixed statistics", () => {
  assert.match(
    usageQuery("StoredBytes", target, now).query,
    /resourceID = "ocid1.bucket.oc1..fixture"/,
  );
  assert.match(usageQuery("StoredBytes", target, now).query, /\.max\(\)$/);
  assert.match(usageQuery("AllRequests", target, now).query, /\.sum\(\)$/);
  assert.throws(() =>
    usageQuery("StoredBytes", { ...target, bucketId: 'bad"query' }, now),
  );
});
test("fresh complete post-upload windows preserve source and observation times", () => {
  const result = readMetric("StoredBytes", stream(), target, now);
  assert.equal(result.value, 1048576);
  assert.equal(result.sourceAt, new Date(now - 600000).toISOString());
  assert.equal(result.observedAt, new Date(now).toISOString());
  assert.equal(result.status, "known");
  assert.equal(
    readMetric("StoredBytes", stream("StoredBytes", 0), target, now).value,
    0,
  );
});
test("missing, stale, future, pre-upload and malformed data remain unknown", () => {
  for (const raw of [
    [],
    null,
    stream("StoredBytes", -1),
    stream("StoredBytes", NaN),
    stream("StoredBytes", 1, uploadedAt + 1),
    stream("StoredBytes", 1, now + 1),
    stream("StoredBytes", 1, now - 5400001),
  ]) {
    const result = readMetric("StoredBytes", raw, target, now);
    assert.equal(result.status, "unknown");
    assert.equal(result.value, null);
  }
});

test("only complete aggregation end instants can establish measured zero", () => {
  const at = Date.parse("2026-11-14T00:00:00Z");
  const scope = { ...target, uploadedAt: at - 3600000 };
  const series = stream("StoredBytes", 0, at)[0];
  assert.ok(series);
  const observe = (timestamp: string) =>
    readMetric(
      "StoredBytes",
      [{ ...series, aggregatedDatapoints: [{ timestamp, value: 0 }] }],
      scope,
      at,
    );
  for (const instant of [
    "2026-11-14T00:00:00.000Z",
    "2026-11-14T00:00:00.000000000Z",
    "2026-11-14T01:00:00+01:00",
  ]) {
    assert.deepEqual(observe(instant), {
      metric: "StoredBytes",
      status: "known",
      value: 0,
      sourceAt: "2026-11-14T00:00:00.000Z",
      observedAt: "2026-11-14T00:00:00.000Z",
    });
  }
  for (const timestamp of [
    "2026-11-14",
    "2026-11-14T00:00:00",
    "2026-11-13T24:00:00Z",
    "2026-11-13T23:59:59.999Z",
    "2026-11-14T00:00:00.0001Z",
    "2026-11-14T01:00:00.0000000001+01:00",
    "2026-11-14T00:00:00.001Z",
  ]) {
    const result = observe(timestamp);
    assert.equal(result.status, "unknown", timestamp);
    assert.equal(result.sourceAt, null);
    assert.equal(result.value, null);
  }
});

test("Monitoring orders distinct fractional instants within a wire millisecond", () => {
  const series = stream("StoredBytes", 0)[0];
  assert.ok(series);
  const points = [
    { timestamp: "2026-11-14T01:00:00.125011Z", value: 1 },
    { timestamp: "2026-11-14T02:00:00.1250110001+01:00", value: 2 },
  ];
  const scope = { ...target, uploadedAt: Date.parse("2026-11-14T00:00:00Z") };
  const observe = (aggregatedDatapoints: typeof points) =>
    readMetric(
      "StoredBytes",
      [{ ...series, aggregatedDatapoints }],
      scope,
      now,
    );
  assert.equal(observe(points).value, 2);
  assert.equal(observe(points).sourceAt, "2026-11-14T01:00:00.125011Z");
  assert.equal(
    observe([
      ...points,
      { timestamp: "2026-11-14T01:00:00.125011000100Z", value: 3 },
    ]).status,
    "unknown",
  );
});

test("Monitoring retains the exact complete-window boundary of a fractional upload", () => {
  const series = stream("StoredBytes", 0)[0];
  assert.ok(series);
  const scope = {
    ...target,
    uploadedAt: Date.parse("2026-11-14T00:00:00.123Z") + 0.456,
  };
  const observe = (timestamp: string) =>
    readMetric(
      "StoredBytes",
      [{ ...series, aggregatedDatapoints: [{ timestamp, value: 0 }] }],
      scope,
      now,
    );
  assert.equal(observe("2026-11-14T01:00:00.123455999Z").status, "unknown");
  assert.equal(observe("2026-11-14T01:00:00.123456Z").value, 0);
  assert.equal(
    observe("2026-11-14T02:00:00.123456+01:00").sourceAt,
    "2026-11-14T01:00:00.123456Z",
  );
});
test("wrong bucket, compartment, tier and ambiguous streams cannot warn", () => {
  const raw = stream();
  for (const changed of [
    { ...raw[0], compartmentId: "other" },
    { ...raw[0], dimensions: { ...raw[0]?.dimensions, resourceID: "other" } },
    { ...raw[0], dimensions: { ...raw[0]?.dimensions, tier: "Archive" } },
  ])
    assert.equal(
      readMetric("StoredBytes", [changed], target, now).status,
      "unknown",
    );
  assert.equal(
    readMetric("StoredBytes", [...raw, ...raw], target, now).status,
    "unknown",
  );
  assert.equal(
    readMetric("AllRequests", stream("AllRequests", 7), target, now).value,
    7,
  );
});

test("Monitoring transport bounds bodies, rejects pagination and never retries", async () => {
  const { monitoringTransport } = await import("../src/providers/oci/usage.ts");
  for (const mode of ["oversize", "pagination", "error"]) {
    let calls = 0,
      cancelled = false;
    const transport = monitoringTransport(
      "eu-frankfurt-1",
      target.compartment,
      { signHttpRequest() {} },
      async () => {
        calls++;
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(65537));
            },
            cancel() {
              cancelled = true;
            },
          }),
          {
            status: mode === "error" ? 500 : 200,
            headers: mode === "pagination" ? { "opc-next-page": "next" } : {},
          },
        );
      },
    );
    await assert.rejects(
      transport(
        usageQuery("StoredBytes", target, now),
        new AbortController().signal,
      ),
    );
    assert.equal(calls, 1);
    assert.equal(cancelled, true);
  }
});

test("Monitoring accepts measured data only from a complete HTTP 200 response", async () => {
  const { monitoringTransport } = await import("../src/providers/oci/usage.ts");
  const raw = stream("StoredBytes", 0);
  const query = usageQuery("StoredBytes", target, now);
  const send = (response?: ResponseInit) =>
    monitoringTransport(
      "eu-frankfurt-1",
      target.compartment,
      { signHttpRequest() {} },
      async () => Response.json(raw, response),
    )(query, new AbortController().signal);
  assert.deepEqual(await send(), raw);
  for (const response of [
    { status: 206 },
    { headers: { "opc-next-page": "" } },
    { headers: { "opc-next-page": "opaque" } },
  ]) {
    await assert.rejects(send(response), /Monitoring response unavailable/);
  }
});

test("Monitoring transport preserves a fixed signed target and parsed source payload", async () => {
  const { monitoringTransport } = await import("../src/providers/oci/usage.ts");
  let sends = 0;
  const transport = monitoringTransport(
    "eu-frankfurt-1",
    target.compartment,
    {
      signHttpRequest(r) {
        assert.equal(r.method, "POST");
      },
    },
    async (url, init) => {
      sends++;
      assert.ok(
        String(url).startsWith(
          "https://telemetry.eu-frankfurt-1.oraclecloud.com/20180401/metrics/actions/summarizeMetricsData?compartmentId=",
        ),
      );
      assert.equal(init?.redirect, "error");
      return Response.json(stream());
    },
  );
  assert.deepEqual(
    await transport(
      usageQuery("StoredBytes", target, now),
      new AbortController().signal,
    ),
    stream(),
  );
  assert.equal(sends, 1);
});

test("standard tier spelling is normalized without accepting archive data", () => {
  const raw = stream();
  const first = raw[0];
  if (!first) throw Error();
  first.dimensions.tier = "standard";
  assert.equal(readMetric("StoredBytes", raw, target, now).status, "known");
});

test("Monitoring stops waiting for headers and cancels a response that arrives after execution abort", async () => {
  const { monitoringTransport } = await import("../src/providers/oci/usage.ts");
  const execution = new AbortController();
  const response = Promise.withResolvers<Response>();
  const dispatched = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const transport = monitoringTransport(
    "eu-frankfurt-1",
    target.compartment,
    { signHttpRequest() {} },
    () => {
      dispatched.resolve();
      return response.promise;
    },
  );
  const pending = transport(
    usageQuery("StoredBytes", target, now),
    execution.signal,
  );
  await dispatched.promise;
  execution.abort();
  assert.equal(
    await Promise.race([
      pending.then(
        () => "accepted",
        () => "aborted",
      ),
      new Promise((resolve) => setTimeout(resolve, 100, "still waiting")),
    ]),
    "aborted",
  );
  response.resolve(
    new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled.resolve();
          return new Promise(() => {});
        },
      }),
    ),
  );
  assert.equal(
    await Promise.race([
      cancelled.promise.then(() => "cancelled"),
      new Promise((resolve) => setTimeout(resolve, 100, "still waiting")),
    ]),
    "cancelled",
  );
});

test("Monitoring rejects an incomplete response at execution abort even when cancellation stalls", async () => {
  const { monitoringTransport } = await import("../src/providers/oci/usage.ts");
  const execution = new AbortController();
  const reading = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        reading.resolve();
        return new Promise(() => {});
      },
      cancel: () => new Promise(() => {}),
    },
    { highWaterMark: 0 },
  );
  const transport = monitoringTransport(
    "eu-frankfurt-1",
    target.compartment,
    { signHttpRequest() {} },
    async () => new Response(body),
  );
  const pending = transport(
    usageQuery("StoredBytes", target, now),
    execution.signal,
  );
  await reading.promise;
  execution.abort();
  assert.equal(
    await Promise.race([
      pending.then(
        () => "accepted",
        () => "aborted",
      ),
      new Promise((resolve) => setTimeout(resolve, 100, "still waiting")),
    ]),
    "aborted",
  );
  assert.equal(body.locked, false);
});
