import assert from "node:assert/strict";
import test from "node:test";
import type { HttpRequest } from "oci-common";
import { models } from "oci-objectstorage";
import { makeBucket } from "../src/providers/oci/bucket.ts";
import {
  BucketFailure,
  boundedObjectSdk,
  bucketClient,
  safeBucketSdk,
} from "../src/providers/oci/client.ts";
import { managedBucketTeardown } from "../src/providers/oci/managed-teardown.ts";
import { dispatcher, FakeOci, intent } from "./fakes/oci.ts";

test("real SDK requests opt-in bucket metadata through read and conditional teardown", async () => {
  const fake = new FakeOci(),
    budget = dispatcher(),
    seen: HttpRequest[] = [];
  const bucketPath = `/n/${intent.namespace}/b/${intent.bucket}`;
  const sdk = safeBucketSdk({
    async send(request) {
      seen.push(request);
      const url = new URL(request.uri);
      if (url.pathname === `/n/${intent.namespace}/b`) {
        if (request.method === "GET")
          return Response.json(fake.value ? [fake.value] : []);
        assert.equal(request.method, "POST");
        const created = await fake.createBucket({
          namespaceName: intent.namespace,
          createBucketDetails: JSON.parse(String(request.body)),
        });
        return Response.json(created.bucket, {
          headers: { etag: created.eTag },
        });
      }
      if (url.pathname === bucketPath) {
        if (request.method === "DELETE") {
          await fake.deleteBucket({
            namespaceName: intent.namespace,
            bucketName: intent.bucket,
            ifMatch: request.headers.get("if-match") ?? "",
          });
          return new Response(null, { status: 204 });
        }
        assert.equal(request.method, "GET");
        assert.ok(fake.value);
        const body = structuredClone(fake.value);
        // GetBucket omits this optional field unless selected; CreateBucket returns it.
        if (!url.searchParams.get("fields")?.split(",").includes("autoTiering"))
          delete body.autoTiering;
        return Response.json(body, { headers: { etag: body.etag } });
      }
      assert.equal(request.method, "GET");
      if (url.pathname === `${bucketPath}/retentionRules`)
        return Response.json({ items: [] });
      if (url.pathname === `${bucketPath}/o`)
        return Response.json({ objects: [] });
      assert.ok([`${bucketPath}/p`, `${bucketPath}/u`].includes(url.pathname));
      return Response.json([]);
    },
  });
  try {
    const bucket = makeBucket(intent, bucketClient(sdk, budget, intent.region));
    const known = await bucket.create();
    assert.equal(fake.creates, 1);
    assert.deepEqual(await bucket.read(known), known);
    const cleanupStart = budget.calls.length;
    await bucket.remove(known);
    assert.equal(fake.value, undefined);
    assert.equal(fake.deletes, 1);
    assert.equal(fake.lastIfMatch, known.etag);
    assert.equal(seen.length, budget.calls.length);
    assert.ok(
      budget.calls
        .slice(cleanupStart)
        .every(
          (action) =>
            action === "inspect_cleanup" || action === "delete_bucket",
        ),
    );
    const reads = seen.filter(
      (r) => r.method === "GET" && new URL(r.uri).pathname === bucketPath,
    );
    assert.equal(reads.length, 3);
    assert.ok(
      reads.every(
        (r) => new URL(r.uri).searchParams.get("fields") === "autoTiering",
      ),
    );
  } finally {
    sdk.close();
  }
});

test("missing unknown or enabled auto-tiering blocks reads and deletion with a safe category", async () => {
  for (const setting of [
    undefined,
    models.Bucket.AutoTiering.UnknownValue,
    models.Bucket.AutoTiering.InfrequentAccess,
  ]) {
    const fake = new FakeOci(),
      bucket = makeBucket(
        intent,
        bucketClient(fake, dispatcher(), intent.region),
      );
    const known = await bucket.create();
    assert.ok(fake.value);
    if (setting === undefined) delete fake.value.autoTiering;
    else fake.value.autoTiering = setting;
    for (const work of [() => bucket.read(known), () => bucket.remove(known)])
      await assert.rejects(
        work(),
        (error) =>
          error instanceof BucketFailure && error.code === "configuration",
      );
    assert.equal(fake.deletes, 0);
  }
});

test("managed teardown uses each pinned SDK listing and sends only a revision-bound DELETE", async () => {
  const target = {
    tenancy: "synthetic-tenancy",
    compartment: intent.compartment,
    namespace: intent.namespace,
    region: intent.region,
    name: "Fixture.ManagedTeardown",
    instance: intent.marker,
  };
  const id = "ocid1.bucket.oc1.eu-frankfurt-1.synthetic_managed_teardown";
  const revision = "fixture-managed-revision";
  const observedAt = "2026-11-29T14:00:00.000Z";
  const date = new Date(observedAt).toUTCString();
  const deleteRef = "fixture/delete/response";
  const absenceRef = "fixture/absence/response";
  const location = `/n/${target.namespace}/b/${target.name}`;
  const seen: { url: URL; method: string | undefined }[] = [];
  const signed: string[] = [];
  let contents:
    | "empty"
    | "version"
    | "upload"
    | "incomplete"
    | "incomplete-versions"
    | "incomplete-uploads"
    | "incomplete-absence"
    | "wrong-absence-scope"
    | "same-name"
    | "oversized-absence"
    | "unproven-absence"
    | "denied-absence" = "empty";
  let deleteStatus = 204;
  let deleted = false;
  const provider = managedBucketTeardown(target, (signal) =>
    boundedObjectSdk(
      {
        async signHttpRequest(request) {
          signed.push(request.uri);
          request.headers.set("authorization", "synthetic-request-signature");
          if (request.method === "DELETE")
            assert.equal(request.headers.get("if-match"), revision);
        },
      },
      signal,
      async (input, options) => {
        const url = new URL(String(input));
        const headers = new Headers(options?.headers);
        const method = options?.method;
        assert.equal(
          headers.get("authorization"),
          "synthetic-request-signature",
        );
        assert.equal(options?.redirect, "error");
        assert.ok(options?.signal && !options.signal.aborted);
        seen.push({ url, method });
        assert.equal(
          url.hostname,
          `objectstorage.${target.region}.oraclecloud.com`,
        );
        if (url.pathname === location && method === "DELETE") {
          assert.equal(headers.get("if-match"), revision);
          assert.equal(url.search, "");
          deleted = deleteStatus === 204;
          return new Response(null, {
            status: deleteStatus,
            headers: { date, "opc-request-id": deleteRef },
          });
        }
        assert.equal(method, "GET");
        if (url.pathname === location) {
          assert.equal(url.search, "?fields=autoTiering");
          return Response.json(
            {
              id,
              etag: revision,
              name: target.name,
              namespace: target.namespace,
              compartmentId: target.compartment,
              freeformTags: { "berth-marker": target.instance },
              publicAccessType: "NoPublicAccess",
              storageTier: "Standard",
            },
            { headers: { etag: revision } },
          );
        }
        if (url.pathname === `${location}/o`) {
          assert.equal(url.search, "?limit=2");
          return Response.json(
            contents === "incomplete"
              ? { objects: [], nextStartWith: "more" }
              : { objects: [] },
          );
        }
        if (url.pathname === `${location}/objectversions`) {
          assert.equal(url.search, "?limit=2");
          return Response.json(
            {
              items:
                contents === "version"
                  ? [
                      {
                        name: "old",
                        versionId: "version-1",
                        isDeleteMarker: true,
                      },
                    ]
                  : [],
            },
            contents === "incomplete-versions"
              ? { headers: { "opc-next-page": "more" } }
              : undefined,
          );
        }
        if (url.pathname === `${location}/u`) {
          assert.equal(url.search, "?limit=1");
          return Response.json(
            contents === "upload"
              ? [
                  {
                    namespace: target.namespace,
                    bucket: target.name,
                    object: "pending",
                    uploadId: "fixture-upload",
                    timeCreated: "2026-11-29T14:00:00Z",
                  },
                ]
              : [],
            contents === "incomplete-uploads"
              ? { headers: { "opc-next-page": "more" } }
              : undefined,
          );
        }
        assert.equal(url.pathname, `/n/${target.namespace}/b`);
        assert.equal(url.searchParams.get("compartmentId"), target.compartment);
        assert.equal(deleted, true);
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          compartmentId: target.compartment,
          limit: "1000",
        });
        if (contents === "denied-absence")
          return new Response(null, { status: 404 });
        if (contents === "oversized-absence")
          return Response.json([
            {
              name: "Fixture.First",
              namespace: target.namespace,
              compartmentId: target.compartment,
              padding: "x".repeat(1024 * 1024),
            },
          ]);
        const buckets = [
          "Fixture.First",
          "Fixture.Second",
          "Fixture.Third",
        ].map((name) => ({
          name,
          namespace: target.namespace,
          compartmentId: target.compartment,
        }));
        const third = buckets[2];
        assert.ok(third);
        if (contents === "wrong-absence-scope") third.namespace = "different";
        if (contents === "same-name") third.name = target.name;
        const responseHeaders = new Headers({
          date,
          "opc-request-id": absenceRef,
        });
        if (contents === "incomplete-absence")
          responseHeaders.set("opc-next-page", "more");
        if (contents === "unproven-absence")
          responseHeaders.delete("opc-request-id");
        return Response.json(buckets, { headers: responseHeaders });
      },
    ),
  );
  const signal = AbortSignal.timeout(1000);
  const observe = (step: Parameters<typeof provider>[0], etag = revision) =>
    provider(step, target, id, etag, signal);
  assert.deepEqual(await observe("identity"), {
    kind: "identified",
    bucket: { ...target, id, access: "NoPublicAccess", tier: "Standard" },
    revision,
  });
  assert.deepEqual(await observe("revision"), await observe("identity"));
  for (const step of ["objects", "versions", "uploads"] as const) {
    assert.deepEqual(await observe(step), { kind: "empty" });
  }
  contents = "version";
  assert.deepEqual(await observe("versions"), { kind: "nonempty" });
  contents = "upload";
  assert.deepEqual(await observe("uploads"), { kind: "nonempty" });
  contents = "incomplete";
  assert.deepEqual(await observe("objects"), { kind: "incomplete" });
  contents = "incomplete-versions";
  assert.deepEqual(await observe("versions"), { kind: "incomplete" });
  contents = "incomplete-uploads";
  assert.deepEqual(await observe("uploads"), { kind: "incomplete" });
  for (const status of [401, 403, 409]) {
    deleteStatus = status;
    assert.deepEqual(await observe("delete"), { kind: "rejected" });
  }
  deleteStatus = 500;
  await assert.rejects(() => observe("delete"), { message: "unknown-outcome" });
  deleteStatus = 412;
  assert.deepEqual(await observe("delete"), { kind: "changed" });
  deleteStatus = 204;
  assert.deepEqual(await observe("delete"), {
    kind: "deleted",
    receipt: { status: 204, requestId: deleteRef, observedAt },
  });
  assert.deepEqual(await observe("absence"), {
    kind: "absent",
    target,
    providerId: id,
    revision,
    receipt: { status: 200, requestId: absenceRef, observedAt },
  });
  for (const partial of [
    "incomplete-absence",
    "wrong-absence-scope",
    "same-name",
    "unproven-absence",
  ] as const) {
    contents = partial;
    assert.deepEqual(await observe("absence"), { kind: "incomplete" });
  }
  contents = "denied-absence";
  await assert.rejects(() => observe("absence"), BucketFailure);
  contents = "oversized-absence";
  await assert.rejects(() => observe("absence"), BucketFailure);
  await assert.rejects(
    () =>
      provider(
        "identity",
        { ...target, region: "eu-madrid-2" },
        id,
        null,
        signal,
      ),
    { message: "invalid-intent" },
  );
  await assert.rejects(() => observe("delete", "*"), { message: "revision" });
  assert.equal(seen.filter((request) => request.method === "DELETE").length, 6);
  assert.equal(seen.length, 24);
  assert.deepEqual(
    signed,
    seen.map(({ url }) => url.href),
  );
});
