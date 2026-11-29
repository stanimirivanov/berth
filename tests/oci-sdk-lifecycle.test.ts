import assert from "node:assert/strict";
import test from "node:test";
import type { HttpRequest } from "oci-common";
import { makeBucket } from "../src/providers/oci/bucket.ts";
import {
  bucketClient,
  objectClient,
  safeBucketSdk,
} from "../src/providers/oci/client.ts";
import { retryObserver } from "../src/providers/oci/retry-observation.ts";
import {
  makeTrialObject,
  type ProbeReceipt,
  probeIntent,
} from "../src/providers/oci/trial-object.ts";
import { dispatcher, intent } from "./fakes/oci.ts";
import { OciWire } from "./fakes/oci-wire.ts";

async function fixture(
  override?: (request: HttpRequest, response: Response) => Response,
) {
  const wire = new OciWire(),
    budget = dispatcher();
  const createSdk = () =>
    safeBucketSdk({
      async send(request) {
        // At the actual SDK/HTTP boundary, every send must already have its own budget dispatch.
        assert.equal(budget.calls.length, wire.requests.length + 1);
        const response = await wire.send(request);
        return override?.(request, response) ?? response;
      },
    });
  const sdk = createSdk();
  const buckets = makeBucket(intent, bucketClient(sdk, budget, intent.region));
  try {
    const bucket = await buckets.create();
    assert.deepEqual(await buckets.read(bucket), bucket);
    const saved = probeIntent(intent),
      client = objectClient(sdk, budget, intent.region);
    let persisted = false,
      receipt: ProbeReceipt | undefined;
    const journal = {
      async saveIntent(value: typeof saved) {
        assert.deepEqual(value, saved);
        persisted = true;
      },
      async saveReceipt(value: ProbeReceipt) {
        receipt = value;
      },
    };
    wire.beforePut = () => assert.equal(persisted, true);
    const probe = makeTrialObject({ intent: saved, bucket }, client, journal);
    return {
      wire,
      createSdk,
      budget,
      sdk,
      buckets,
      bucket,
      saved,
      client,
      journal,
      probe,
      get receipt() {
        return receipt;
      },
    };
  } catch (error) {
    sdk.close();
    throw error;
  }
}

test("offline pinned OCI SDK completes one-MiB lifecycle across fresh helpers within cleanup reserve", async (t) => {
  const f = await fixture();
  const restoredSdk = f.createSdk();
  const restoredClient = objectClient(restoredSdk, f.budget, intent.region);
  const restoredBucket = makeBucket(intent, restoredClient.bucket);
  try {
    const receipt = await f.probe.upload();
    assert.equal(
      receipt.digest,
      "fbbab289f7f94b25736c58be46a994c441fd02552cc6022352e3d86d2fab7c83",
    );
    assert.equal(f.wire.object?.bytes.length, 1048576);
    assert.deepEqual(f.receipt, receipt);
    const resumed = makeTrialObject(
      structuredClone({ intent: f.saved, bucket: f.bucket, receipt }),
      restoredClient,
      f.journal,
    );
    await resumed.read();
    await resumed.upload();
    assert.equal(f.wire.requests.filter((r) => r.method === "PUT").length, 1);
    const start = f.budget.calls.length;
    assert.ok(start <= 160);
    assert.ok(
      f.budget.calls.every((a) =>
        ["inspect", "create_bucket", "put_object"].includes(a),
      ),
    );
    await resumed.remove();
    await restoredBucket.remove(f.bucket);
    assert.equal(f.wire.object, undefined);
    assert.equal(f.wire.bucket, undefined);
    const cleanup = f.budget.calls.slice(start);

    assert.ok(cleanup.length <= 40);
    assert.ok(cleanup.length > 0);
    assert.ok(
      cleanup.every((a) =>
        ["inspect_cleanup", "delete_object", "delete_bucket"].includes(a),
      ),
    );
    assert.equal(f.budget.calls.length, f.wire.requests.length);
    const deletes = f.wire.requests.filter((r) => r.method === "DELETE");
    assert.equal(deletes.length, 2);
    assert.equal(deletes[0]?.headers.get("if-match"), receipt.etag);
    assert.equal(deletes[1]?.headers.get("if-match"), f.bucket.etag);
    const sent = f.wire.requests.length;
    await restoredBucket.remove(f.bucket);
    assert.equal(
      f.wire.requests.filter((r) => r.method === "DELETE").length,
      2,
    );
    assert.ok(f.wire.requests.length > sent); // An already-absent resource still needs authenticated listing.
    assert.ok(f.budget.calls.length - start <= 40);
    t.diagnostic(
      `normal=${start}/160; teardown=${cleanup.length}/40; including repeated absence=${f.budget.calls.length - start}/40`,
    );
  } finally {
    restoredSdk.close();
    f.sdk.close();
  }
});

test("the pinned SDK cannot authorize mutation using wrongly typed bucket safety metadata", async () => {
  const f = await fixture();
  try {
    assert.ok(f.wire.bucket);
    for (const malformed of [
      { isBucketKeyEnabled: "false" },
      { kmsKeyId: false },
      { objectLifecyclePolicyEtag: 0 },
    ]) {
      Object.assign(f.wire.bucket, malformed);
      await assert.rejects(f.probe.upload(), /configuration/);
      await assert.rejects(f.buckets.remove(f.bucket), /configuration/);
      for (const key of Object.keys(malformed)) delete f.wire.bucket[key];
    }
    assert.equal(
      f.wire.requests.some((r) => r.method === "PUT" || r.method === "DELETE"),
      false,
    );
    assert.equal(f.budget.calls.length, f.wire.requests.length);
  } finally {
    f.sdk.close();
  }
});

test("incomplete bucket identities from the SDK or Retry cannot establish ownership", async () => {
  const f = await fixture();
  try {
    assert.ok(f.wire.bucket);
    const provider = retryObserver(
      intent,
      { async signHttpRequest() {} },
      async () =>
        Response.json(f.wire.bucket, {
          headers: {
            date: "Sat, 14 Nov 2026 01:10:00 GMT",
            etag: f.bucket.etag,
            "opc-request-id": "fixture-read",
          },
        }),
    );
    for (const id of [
      "ocid1.bucket.",
      "ocid1.bucket.oc1.fixture",
      "ocid1.bucket.oc1..",
    ]) {
      f.wire.bucket.id = id;
      // Even agreeing persisted and remote identities need a complete provider ID.
      await assert.rejects(f.buckets.remove({ ...f.bucket, id }), /revision/);
      assert.equal(
        (await provider.observe(intent, "bucket", Date.now() + 1000)).kind,
        "inconclusive",
      );
    }
    for (const optional of [
      { id: f.bucket.id },
      {
        id: "ocid1.bucket.oc1.eu-frankfurt-1.regional",
        kmsKeyId: null,
        isBucketKeyEnabled: null,
        objectLifecyclePolicyEtag: null,
      },
      { id: f.bucket.id, isBucketKeyEnabled: false },
    ]) {
      Object.assign(f.wire.bucket, optional);
      const known = { ...f.bucket, id: optional.id };
      assert.deepEqual(await f.buckets.read(known), known);
      const retained = {
        ...intent,
        operation: "00000000-0000-4000-8000-000000000003",
        marker: "00000000-0000-4000-8000-000000000004",
        retrySource: intent.operation,
        retainedBucket: known,
      };
      const child = {
        ...known,
        operation: retained.operation,
        marker: retained.marker,
      };
      assert.deepEqual(
        await makeBucket(retained, f.client.bucket).read(child),
        child,
      );
      const observed = await provider.observe(
        intent,
        "bucket",
        Date.now() + 1000,
      );
      assert.equal(observed.kind, "present");
      assert.equal(observed.configurationMatches, true);
    }
    assert.equal(
      f.wire.requests.some((r) => r.method === "DELETE"),
      false,
    );
  } finally {
    f.sdk.close();
  }
});

test("the pinned SDK validates retained bucket identity and types before ownership", async () => {
  const f = await fixture();
  const retained = {
    ...intent,
    operation: "00000000-0000-4000-8000-000000000003",
    marker: "00000000-0000-4000-8000-000000000004",
    retrySource: intent.operation,
    retainedBucket: f.bucket,
  };
  const child = {
    ...f.bucket,
    operation: retained.operation,
    marker: retained.marker,
  };
  const bucket = makeBucket(retained, f.client.bucket);
  try {
    assert.ok(f.wire.bucket);
    f.wire.bucket.id = "ocid1.bucket.oc1..";
    await assert.rejects(bucket.read(child), /revision/);
    f.wire.bucket.id = "ocid1.bucket.oc1..foreign";
    f.wire.bucket.isBucketKeyEnabled = "false";
    await assert.rejects(bucket.read(child), /configuration/);
    f.wire.bucket.isBucketKeyEnabled = true;
    await assert.rejects(bucket.read(child), /ownership/);
    f.wire.bucket.id = f.bucket.id;
    await assert.rejects(bucket.read(child), /configuration/);
    f.wire.bucket.isBucketKeyEnabled = false;
    assert.deepEqual(await bucket.read(child), child);
  } finally {
    f.sdk.close();
  }
});

test("an incomplete SDK bucket listing never authorizes creation or proves cleanup", async () => {
  for (const [response, refusal] of [
    [{ status: 206 }, /unavailable/],
    [{ headers: { "opc-next-page": "" } }, /unavailable/],
    [{ headers: { "opc-next-page": "opaque" } }, /collision/],
  ] as const) {
    const requests: string[] = [];
    const budget = dispatcher();
    const sdk = safeBucketSdk({
      async send(request) {
        requests.push(request.method);
        return Response.json([], response);
      },
    });
    try {
      let verified = false;
      const bucket = makeBucket(
        intent,
        bucketClient(sdk, budget, intent.region),
        {
          preparing() {},
          async verified() {
            verified = true;
          },
        },
      );
      await assert.rejects(bucket.create(), refusal);
      await assert.rejects(
        bucket.remove({
          id: "ocid1.bucket.oc1..fixture",
          etag: "fixture-tag",
          operation: intent.operation,
          marker: intent.marker,
        }),
        refusal,
      );
      assert.equal(verified, false);
      assert.deepEqual(requests, ["GET", "GET"]);
      assert.deepEqual(budget.calls, ["inspect", "inspect_cleanup"]);
    } finally {
      sdk.close();
    }
  }
});

test("an unexpected CreateBucket success cannot establish identity through the pinned SDK", async () => {
  for (const [details, refusal] of [
    [{ status: 206 }, /unknown-outcome/],
    [{ headers: { "opc-next-page": "" } }, /unknown-outcome/],
    [{ headers: { "opc-next-page": "unseen" } }, /unknown-outcome/],
    [{ status: 409 }, /collision/],
  ] as const) {
    const wire = new OciWire(),
      budget = dispatcher();
    const sdk = safeBucketSdk({
      async send(request) {
        const response = await wire.send(request);
        if (request.method !== "POST") return response;
        return new Response(response.body, {
          status: details.status ?? response.status,
          headers: { etag: "bucket-1", ...details.headers },
        });
      },
    });
    try {
      const bucket = makeBucket(
        intent,
        bucketClient(sdk, budget, intent.region),
      );
      await assert.rejects(bucket.create(), refusal);
      assert.deepEqual(
        wire.requests.map((request) => request.method),
        ["GET", "POST"],
      );
      assert.deepEqual(budget.calls, ["inspect", "create_bucket"]);
    } finally {
      sdk.close();
    }
  }
});

test("an empty but present object cursor blocks upload and bucket deletion", async () => {
  const f = await fixture((request, response) =>
    new URL(request.uri).pathname.endsWith("/o")
      ? Response.json({ objects: [], nextStartWith: "" })
      : response,
  );
  try {
    await assert.rejects(f.probe.upload(), /collision/);
    await assert.rejects(f.buckets.remove(f.bucket), /not-empty/);
    assert.equal(
      f.wire.requests.some((r) => r.method === "PUT" || r.method === "DELETE"),
      false,
    );
    assert.equal(f.budget.calls.length, f.wire.requests.length);
  } finally {
    f.sdk.close();
  }
});

test("the SDK cannot discard a continuation header on an object listing", async () => {
  const f = await fixture((request, response) =>
    new URL(request.uri).pathname.endsWith("/o")
      ? Response.json(
          { objects: [] },
          { headers: { "opc-next-page": "opaque" } },
        )
      : response,
  );
  try {
    await assert.rejects(f.probe.upload(), /unavailable/);
    assert.equal(
      f.wire.requests.some((r) => r.method === "PUT"),
      false,
    );
  } finally {
    f.sdk.close();
  }
});

test("SDK collection shapes must prove emptiness before object writes or bucket deletion", async () => {
  let malformed = "";
  const f = await fixture((request, response) => {
    if (!malformed || !new URL(request.uri).pathname.endsWith(malformed))
      return response;
    if (malformed === "/o") return Response.json({ objects: [], prefixes: {} });
    return Response.json({ items: "" });
  });
  try {
    malformed = "/o";
    await assert.rejects(f.probe.upload(), /collision/);
    await assert.rejects(f.buckets.remove(f.bucket), /not-empty/);
    malformed = "/retentionRules";
    await assert.rejects(f.probe.upload(), /configuration/);
    await assert.rejects(f.buckets.remove(f.bucket), /configuration/);
    assert.equal(
      f.wire.requests.some((r) => r.method === "PUT" || r.method === "DELETE"),
      false,
    );
    assert.equal(f.budget.calls.length, f.wire.requests.length);
  } finally {
    f.sdk.close();
  }
});

test("pinned SDK object inventory requires omitted or empty prefix arrays", async () => {
  let objectPrefixes: null | [] | undefined,
    versionPrefixes: null | [] | undefined;
  const f = await fixture((request, response) => {
    if (request.method !== "GET") return response;
    const path = new URL(request.uri).pathname;
    if (path.endsWith("/o") && objectPrefixes !== undefined)
      return Response.json({ objects: [], prefixes: objectPrefixes });
    if (path.endsWith("/objectversions"))
      return Response.json({ items: [], prefixes: versionPrefixes });
    return response;
  });
  try {
    objectPrefixes = null;
    await assert.rejects(f.probe.upload(), /collision/);
    await assert.rejects(f.buckets.remove(f.bucket), /not-empty/);
    objectPrefixes = [];
    versionPrefixes = null;
    await assert.rejects(f.probe.upload(), /configuration/);
    versionPrefixes = [];
    await f.probe.upload();
    assert.ok(f.wire.object);
    assert.ok(f.wire.requests.every((request) => request.method !== "DELETE"));
    assert.equal(f.budget.calls.length, f.wire.requests.length);
  } finally {
    f.sdk.close();
  }
});

test("pinned SDK version proof requires explicit false delete markers", async () => {
  let isDeleteMarker: unknown = false;
  const f = await fixture((request, response) =>
    new URL(request.uri).pathname.endsWith("/objectversions") && f.wire.object
      ? Response.json({
          items: [{ name: "trial.bin", versionId: "null", isDeleteMarker }],
        })
      : response,
  );
  try {
    await f.probe.upload();
    for (const malformed of [undefined, null, "", "false", 0, true]) {
      isDeleteMarker = malformed;
      await assert.rejects(f.probe.remove(), /configuration/);
    }
    assert.ok(f.wire.object);
    assert.ok(f.wire.requests.every((request) => request.method !== "DELETE"));
    isDeleteMarker = false;
    await f.probe.remove();
    assert.equal(f.wire.object, undefined);
    assert.ok(f.wire.requests.some((request) => request.method === "DELETE"));
    assert.equal(f.budget.calls.length, f.wire.requests.length);
  } finally {
    f.sdk.close();
  }
});

test("offline SDK wire corruption foreign metadata and partial inventory cannot authorize deletion", async () => {
  for (const fault of [
    "corrupt",
    "foreignMetadata",
    "partialInventory",
    "revision",
  ] as const) {
    const f = await fixture();
    const restoredSdk = f.createSdk();
    try {
      const receipt = await f.probe.upload();
      if (fault === "revision") {
        assert.ok(f.wire.object);
        f.wire.object.etag = "foreign-revision";
      } else f.wire[fault] = true;
      const resumed = makeTrialObject(
        { intent: f.saved, bucket: f.bucket, receipt },
        objectClient(restoredSdk, f.budget, intent.region),
        f.journal,
      );
      await assert.rejects(
        resumed.remove(),
        {
          corrupt: /checksum/,
          foreignMetadata: /ownership/,
          partialInventory: /collision/,
          revision: /revision/,
        }[fault],
      );
      assert.ok(f.wire.object);
      assert.ok(f.wire.bucket);
      assert.equal(
        f.wire.requests.filter((r) => r.method === "DELETE").length,
        0,
      );
      assert.equal(f.budget.calls.length, f.wire.requests.length);
    } finally {
      restoredSdk.close();
      f.sdk.close();
    }
  }
});

test("offline SDK conditional delete rejection never retries or falls back to unconditional deletion", async () => {
  const f = await fixture();
  try {
    await f.probe.upload();
    f.wire.rejectDelete = true;
    await assert.rejects(f.probe.remove(), /precondition/);
    assert.ok(f.wire.object);
    assert.ok(f.wire.bucket);
    const deletes = f.wire.requests.filter((r) => r.method === "DELETE");
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0]?.headers.get("if-match"), f.receipt?.etag);
    assert.equal(f.budget.calls.length, f.wire.requests.length);
  } finally {
    f.sdk.close();
  }
});
