import assert from "node:assert/strict";
import test from "node:test";
import { readinessTransport } from "../src/providers/oci/readiness.ts";

test("readiness sends exactly one bounded signed GET and rejects pagination or ambiguous target evidence", async () => {
  let calls = 0;
  const check = readinessTransport(
    "eu-frankfurt-1",
    "fixture",
    "ocid1.compartment.oc1..fixture",
    {
      signHttpRequest(request) {
        request.headers.set("authorization", "fixture-signature");
      },
    },
    async (url, init) => {
      calls++;
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "fixture-signature",
      );
      return Response.json(String(url).endsWith("/n/") ? "fixture" : []);
    },
  );
  assert.equal(await check("namespace"), true);
  assert.equal(await check("empty"), true);
  assert.equal(calls, 2);
  for (const response of [
    Response.json("wrong"),
    Response.json([], { headers: { "opc-next-page": "next" } }),
    Response.json([{}]),
    new Response("x".repeat(4097)),
  ]) {
    const bad = readinessTransport(
      "eu-frankfurt-1",
      "fixture",
      "ocid1.compartment.oc1..fixture",
      { signHttpRequest() {} },
      async () => response,
    );
    assert.notEqual(await bad("empty").catch(() => false), true);
  }
});

test("readiness refuses endpoint injection before signer or transport access", () => {
  assert.throws(
    () =>
      readinessTransport(
        "attacker.invalid/path",
        "fixture",
        "ocid1.compartment.oc1..fixture",
        {
          signHttpRequest() {
            throw Error("not called");
          },
        },
      ),
    /target/,
  );
});

test("retained-bucket activation requires a complete scope listing with exactly the approved name", async () => {
  const retained = "berth-00000000000040008000000000000001";
  const namespace = "fixture";
  const compartment = "ocid1.compartment.oc1..fixture";
  const approved = { name: retained, namespace, compartmentId: compartment };
  const check = (entry: unknown[], response?: ResponseInit, retain = true) =>
    readinessTransport(
      "eu-frankfurt-1",
      namespace,
      compartment,
      { signHttpRequest: async () => {} },
      async () => Response.json(entry, response),
      retain ? retained : undefined,
    )("empty");

  assert.equal(await check([approved]), true);
  assert.equal(await check([]), false);
  assert.equal(await check([{ ...approved, name: "foreign" }]), false);
  assert.equal(await check([{ ...approved, compartmentId: "foreign" }]), false);
  assert.equal(await check([], undefined, false), true);
  for (const response of [
    { status: 206 },
    { headers: { "opc-next-page": "" } },
    { headers: { "opc-next-page": "opaque" } },
  ]) {
    assert.equal(await check([], response, false), false);
    assert.equal(await check([approved], response), false);
  }
});

test("readiness resolves a known refusal even when its response cancellation stalls", async () => {
  const check = readinessTransport(
    "eu-frankfurt-1",
    "fixture",
    "ocid1.compartment.oc1..fixture",
    { signHttpRequest() {} },
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel: () => new Promise(() => {}),
        }),
        { status: 403 },
      ),
  );
  assert.equal(
    await Promise.race([
      check("empty"),
      new Promise((resolve) => setTimeout(resolve, 100, "still waiting")),
    ]),
    false,
  );
});

test("readiness stops waiting for a signer at the request deadline", async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const signing = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let sends = 0;
  const check = readinessTransport(
    "eu-frankfurt-1",
    "fixture",
    "ocid1.compartment.oc1..fixture",
    {
      signHttpRequest() {
        entered.resolve();
        return signing.promise;
      },
    },
    async () => {
      sends++;
      return Response.json([]);
    },
  );
  const pending = check("empty");
  await entered.promise;
  controller.abort();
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
  signing.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sends, 0);
});
