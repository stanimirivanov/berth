import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  verify,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { usagePeriod } from "../../contracts/oci-storage.ts";
import {
  bucketReviewFixtureReader,
  fixtureBucketScope,
} from "../../scripts/bucket-review-fixtures.ts";
import type { HostedPostgresConfig } from "../../src/application/retained-trial-ledger/hosted-postgres.ts";
import { managedBucketHost } from "../../src/managed-bucket/host.ts";
import { managedBucketOwnerIntake } from "../../src/managed-bucket/owner-intake.ts";
import {
  boundedObjectSdk,
  managedBucketPageLimit,
} from "../../src/providers/oci/client.ts";
import { managedBucketTeardown } from "../../src/providers/oci/managed-teardown.ts";
import { storageEvidenceSigner } from "../../src/providers/oci/storage-evidence.ts";
import { managedBucketRoles } from "../../src/storage/postgres/managed-bucket-database.ts";
import { fixtureRetryOwner } from "./bucket-provisioning.ts";

export const managedFixtureOrigin =
  "https://berthmanagedbucket241.compute.aws.neon.tech";
export const managedFixtureRead = "managed-read-fixture-only".repeat(2);
export const managedFixtureAction = "managed-action-fixture-only".repeat(2);
export const managedFixtureTrigger = "managed-schedule-fixture";
export const managedFixtureScope = fixtureBucketScope;
const scope = managedFixtureScope;
const password = "berth-test-only";
const regionHost = `objectstorage.${scope.region}.oraclecloud.com`;
const hostedUser = "ocid1.user.oc1..managedfixture";

/** A disposable key and its matching public fingerprint for one synthetic OCI identity. */
function fixtureCredentials() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    publicKey,
    pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    fingerprint: createHash("md5")
      .update(publicKey.export({ type: "spki", format: "der" }))
      .digest("hex")
      .match(/../g)
      ?.join(":"),
  };
}

/** Verify the signer created the canonical OCI request signature and bound every create byte. */
function verifySignature(key: KeyObject, url: URL, init: RequestInit) {
  const headers = new Headers(init.headers);
  const auth = headers.get("authorization") ?? "";
  assert.match(auth, /^Signature version="1"/);
  const names = /headers="([^"]+)"/.exec(auth)?.[1]?.split(" ") ?? [];
  assert.ok(names.includes("(request-target)"));
  assert.ok(names.includes("host"));
  const canonical = names
    .map((name) =>
      name === "(request-target)"
        ? `(request-target): ${init.method?.toLowerCase()} ${url.pathname}${url.search}`
        : `${name.toLowerCase()}: ${headers.get(name)}`,
    )
    .join("\n");
  const signature = /signature="([^"]+)"/.exec(auth)?.[1] ?? "";
  assert.equal(
    verify(
      "RSA-SHA256",
      Buffer.from(canonical),
      key,
      Buffer.from(signature, "base64"),
    ),
    true,
  );
  if (init.method === "POST") {
    assert.equal(typeof init.body, "string");
    assert.equal(
      headers.get("x-content-sha256"),
      createHash("sha256").update(String(init.body)).digest("base64"),
    );
  }
}

/** Capture the dated receipts returned by fixed, signed and intercepted discovery reads. */
async function syntheticNameEvidence(
  credentials: ReturnType<typeof fixtureCredentials>,
) {
  const signer = storageEvidenceSigner(
    scope.tenancy,
    hostedUser,
    credentials.pem,
    credentials.fingerprint,
  );
  const identityHost = `identity.${scope.region}.oci.oraclecloud.com`;
  const identityPath = "/20160918/compartments";
  const bucketPath = `/n/${scope.namespace}/b`;

  /** Serve the entire two-compartment synthetic tenancy, after validating the signed scope. */
  const send: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.ok(init);
    assert.equal(init.method, "GET");
    verifySignature(credentials.publicKey, url, init);
    const compartment = url.searchParams.get("compartmentId");
    const headers = { date: new Date().toUTCString() };
    if (url.hostname === identityHost) {
      assert.equal(url.pathname, identityPath);
      assert.equal(compartment, scope.tenancy);
      assert.equal(url.searchParams.get("compartmentIdInSubtree"), "true");
      assert.equal(url.searchParams.get("accessLevel"), "ANY");
      return Response.json([{ id: scope.compartment }], {
        headers: { ...headers, "opc-request-id": "fixture/discovery" },
      });
    }
    assert.equal(url.hostname, regionHost);
    assert.equal(url.pathname, bucketPath);
    assert.equal(url.searchParams.get("limit"), String(managedBucketPageLimit));
    assert.ok(
      compartment === scope.tenancy || compartment === scope.compartment,
    );
    const root = compartment === scope.tenancy;
    return Response.json(
      root
        ? [
            {
              name: "Fixture.RootCollision",
              compartmentId: compartment,
              namespace: scope.namespace,
            },
          ]
        : [],
      {
        headers: {
          ...headers,
          "opc-request-id": root ? "fixture/list/root" : "fixture/list/managed",
        },
      },
    );
  };

  /** Retain request scope, response date and terminal-page metadata from the signed exchange. */
  async function read(uri: URL, source: string) {
    const headers = new Headers();
    const method = "GET" as const;
    await signer.signHttpRequest({ uri: uri.href, method, headers });
    const response = await send(uri, { method, headers });
    const requestId = response.headers.get("opc-request-id");
    const date = response.headers.get("date");
    const nextPage = response.headers.get("opc-next-page");
    assert.ok(requestId && date);
    assert.equal(response.status, 200);
    assert.equal(nextPage, null);
    return {
      items: await response.json(),
      receipt: {
        source,
        requestId,
        observedAt: new Date(date).toISOString(),
        status: response.status,
        coverage: "complete",
        nextPage,
      },
    };
  }

  const discoverAt = new URL(`https://${identityHost}${identityPath}`);
  discoverAt.searchParams.set("compartmentId", scope.tenancy);
  discoverAt.searchParams.set("compartmentIdInSubtree", "true");
  discoverAt.searchParams.set("accessLevel", "ANY");
  const discovered = await read(discoverAt, "oci-list-compartments");
  const compartments = [
    scope.tenancy,
    ...discovered.items.map((item: { id: string }) => item.id),
  ];
  const pages = await Promise.all(
    compartments.map(async (compartment) => {
      const listAt = new URL(`https://${regionHost}${bucketPath}`);
      listAt.searchParams.set("compartmentId", compartment);
      listAt.searchParams.set("limit", String(managedBucketPageLimit));
      const { receipt, items } = await read(listAt, "oci-list-buckets");
      return {
        ...receipt,
        ...scope,
        compartment,
        names: items.map((item: { name: string }) => item.name),
      };
    }),
  );
  return {
    scope,
    discovery: {
      ...discovered.receipt,
      tenancy: scope.tenancy,
      region: scope.region,
      compartments,
    },
    pages,
  };
}

/** A protocol fixture at the signed fetch boundary with lost responses and retained versions. */
function managedWire(hostedKey: KeyObject, ownerKey: KeyObject) {
  const calls: string[] = [];
  const ownerCalls: string[] = [];
  const failures: unknown[] = [];
  const behavior = { loseCreate: false, loseDelete: false, versions: false };
  const bucketRoot = `/n/${scope.namespace}/b`;
  let retained: Record<string, unknown> | null = null;
  const revision = "fixture-managed-revision";
  const id = "ocid1.bucket.oc1.eu-frankfurt-1.managed_fixture";

  /** Bind each intercepted request to its session's signer and call log. */
  async function send(
    actor: "hosted" | "owner",
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) {
    const publicKey = actor === "hosted" ? hostedKey : ownerKey;
    const observed = actor === "hosted" ? calls : ownerCalls;
    const url = new URL(String(input));
    // The application deliberately hides transport errors. Surface fixture assertions to the test separately.
    try {
      assert.ok(init?.signal && !init.signal.aborted);
      assert.equal(init.redirect, "error");
      assert.equal(url.origin, `https://${regionHost}`);
      verifySignature(publicKey, url, init);
      const headers = {
        etag: revision,
        date: new Date().toUTCString(),
        "opc-request-id": `${actor}/${init.method}/${observed.length}`,
      };
      const path = retained && `${bucketRoot}/${retained.name}`;
      if (init.method === "POST") {
        assert.equal(actor, "hosted");
        observed.push("create");
        assert.equal(url.pathname, bucketRoot);
        assert.equal(retained, null);
        const body = JSON.parse(String(init.body));
        assert.equal(body.compartmentId, scope.compartment);
        assert.match(body.name, /^Fixture\./);
        assert.equal(body.publicAccessType, "NoPublicAccess");
        assert.equal(body.storageTier, "Standard");
        assert.equal(
          body.freeformTags["berth-marker"],
          body.freeformTags["berth-operation"],
        );
        retained = {
          ...body,
          id,
          namespace: scope.namespace,
          etag: revision,
          replicationEnabled: false,
          isReadOnly: false,
        };
        if (!behavior.loseCreate) return Response.json(retained, { headers });
        return new Response(null, { status: 502 });
      }
      if (init.method === "DELETE") {
        observed.push("delete");
        assert.equal(url.pathname, path);
        assert.equal(new Headers(init.headers).get("if-match"), revision);
        if (actor === "hosted" && behavior.loseDelete)
          return new Response(null, { status: 502 });
        retained = null;
        return new Response(null, { status: 204, headers });
      }
      assert.equal(init.method, "GET");
      if (url.pathname === bucketRoot) {
        observed.push("absence");
        assert.equal(url.searchParams.get("compartmentId"), scope.compartment);
        assert.equal(url.searchParams.get("limit"), "1000");
        assert.equal(retained, null);
        return Response.json([], { headers });
      }
      if (url.pathname === path) {
        observed.push("get");
        assert.equal(url.searchParams.get("fields"), "autoTiering");
        return Response.json(retained, { headers });
      }
      if (url.pathname === `${path}/o`) {
        observed.push("objects");
        return Response.json({ objects: [] });
      }
      if (url.pathname === `${path}/objectversions`) {
        observed.push("versions");
        return Response.json({
          items: behavior.versions
            ? [{ name: "fixture", versionId: "v1", isDeleteMarker: false }]
            : [],
        });
      }
      if (url.pathname === `${path}/u`) {
        observed.push("uploads");
        return Response.json([]);
      }
      throw Error("Unexpected OCI request");
    } catch (error) {
      failures.push(error);
      throw error;
    }
  }

  const fetcher: typeof fetch = (input, init) => send("hosted", input, init);
  const ownerFetcher: typeof fetch = (input, init) =>
    send("owner", input, init);
  return {
    calls,
    ownerCalls,
    failures,
    fetcher,
    ownerFetcher,
    behavior,
    id,
  };
}

/** Install the same access matrix and allowance migrations on disposable local PostgreSQL. */
export async function managedHostingFixture() {
  const port = Number(process.env.BERTH_TEST_POSTGRES_PORT);
  assert.ok(
    Number.isInteger(port) && port > 0 && port < 65536,
    "Set BERTH_TEST_POSTGRES_PORT to fresh loopback PostgreSQL",
  );
  const local = {
    host: "127.0.0.1",
    port,
    database: "neondb",
    password,
    connectionTimeoutMillis: 4000,
    statement_timeout: 4000,
  };
  const admin = new Client({ ...local, user: "postgres" });
  await admin.connect();
  const collectorRoles = [
    "berth_oci_storage_runtime",
    "berth_oci_evidence_runtime",
  ];
  const migrations = new URL("../../migrations/", import.meta.url);
  // The compiled fixture lives one directory deeper than TypeScript source.
  const origin = migrations.pathname.endsWith("/dist/migrations/")
    ? new URL("../../../migrations/", import.meta.url)
    : migrations;
  let createdOwner = false;

  /** Remove only the dedicated fixture schemas and roles created on the disposable database. */
  async function clean() {
    await admin.query("RESET ROLE");
    await admin.query("DROP SCHEMA berth_bucket, berth_oci_allowances CASCADE");
    await admin.query(
      `DROP ROLE ${[...Object.values(managedBucketRoles), ...collectorRoles].join(", ")}`,
    );
    if (createdOwner) {
      await admin.query("REVOKE CREATE ON DATABASE neondb FROM neondb_owner");
      await admin.query("DROP ROLE neondb_owner");
    }
  }

  try {
    await admin.query("SET statement_timeout = '4s'");
    const existing = await admin.query(
      "SELECT 1 FROM pg_roles WHERE rolname = 'neondb_owner'",
    );
    createdOwner = existing.rowCount === 0;
    if (createdOwner)
      await admin.query(
        "CREATE ROLE neondb_owner NOLOGIN; GRANT CREATE ON DATABASE neondb TO neondb_owner",
      );
    for (const role of collectorRoles)
      await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT`);
    await admin.query("SET ROLE neondb_owner");
    for (const name of [
      "014_oci_storage",
      "015_oci_storage_provenance",
      "016_oci_monthly_usage",
      "017_oci_owner_evidence",
    ]) {
      await admin.query(await readFile(new URL(`${name}.sql`, origin), "utf8"));
    }
    await admin.query("RESET ROLE");
    for (const name of [
      "018_bucket_provisioning",
      "019_bucket_waiting",
      "020_bucket_retry",
      "021_bucket_verification",
      "022_bucket_teardown",
      "023_managed_bucket_access",
    ]) {
      await admin.query(await readFile(new URL(`${name}.sql`, origin), "utf8"));
    }
    for (const role of Object.values(managedBucketRoles))
      await admin.query(`ALTER ROLE ${role} LOGIN PASSWORD '${password}'`);
  } catch (error) {
    await admin.end();
    throw error;
  }

  const credentials = fixtureCredentials();
  const owner = fixtureCredentials();
  const wire = managedWire(credentials.publicKey, owner.publicKey);
  /** Constrain intercepted database connections to the explicit disposable fixture. */
  const database = (config: HostedPostgresConfig) =>
    new Client({
      ...config,
      ...local,
      ssl: false,
      enableChannelBinding: false,
    });
  const openedAt = Date.now() - 100;
  const observedAt = new Date(openedAt).toISOString();
  const saved = await bucketReviewFixtureReader.read(
    "Fixture.Hosting",
    openedAt,
  );
  assert.ok(saved.allowances);
  await admin.query(
    `INSERT INTO berth_oci_allowances.storage
    (tenancy, attempted_at, settled, last_settled_attempt_at, reading, monthly)
    VALUES ($1, $2, true, $2, $3, $4)`,
    [
      scope.tenancy,
      observedAt,
      saved.allowances.reading,
      saved.allowances.monthly,
    ],
  );
  /** Model privately bound HTTPS database URLs. No fixture path is accepted by the deployable entry. */
  const url = (role: string) =>
    `postgresql://${role}:synthetic@ep-fixture.eu-fixture.aws.neon.tech/neondb?sslmode=verify-full&channel_binding=require`;
  const nameEvidence = await syntheticNameEvidence(credentials);
  const env = {
    BERTH_OCI_TENANCY: scope.tenancy,
    BERTH_OCI_NAMESPACE: scope.namespace,
    BERTH_OCI_REGION: scope.region,
    BERTH_OCI_COMPARTMENT: scope.compartment,
    BERTH_OCI_FREE_PLAN_EVIDENCE: JSON.stringify(saved.account),
    BERTH_OCI_USER: hostedUser,
    BERTH_OCI_KEY: credentials.pem,
    BERTH_OCI_FINGERPRINT: credentials.fingerprint,
    BERTH_MANAGED_NAME_EVIDENCE: JSON.stringify(nameEvidence),
    BERTH_MANAGED_REQUEST_ACTIVITY: JSON.stringify({
      source: "retained-tenant-ledgers",
      coverage: "complete",
      tenancy: scope.tenancy,
      ...saved.requests,
      periodStart: usagePeriod(openedAt).periodStart,
    }),
    BERTH_MANAGED_READ_TOKEN: managedFixtureRead,
    BERTH_MANAGED_ACTION_TOKEN: managedFixtureAction,
    BERTH_MANAGED_RETRY_OWNER_CREDENTIAL: fixtureRetryOwner,
    BERTH_MANAGED_TRIGGER_ID: managedFixtureTrigger,
    BERTH_MANAGED_READ_DATABASE_URL: url(managedBucketRoles.read),
    BERTH_MANAGED_WRITE_DATABASE_URL: url(managedBucketRoles.write),
    BERTH_MANAGED_SETTLEMENT_DATABASE_URL: url(managedBucketRoles.settlement),
    BERTH_MANAGED_ALLOWANCE_DATABASE_URL: url(managedBucketRoles.allowance),
  };
  return {
    wire,
    nameEvidence,
    restart(
      overrides: Partial<Record<keyof typeof env, string | undefined>> = {},
    ) {
      return managedBucketHost(
        { ...env, ...overrides },
        { database, oci: wire.fetcher },
      );
    },
    independentOwnerProvider() {
      const signer = storageEvidenceSigner(
        scope.tenancy,
        "ocid1.user.oc1..independentownerfixture",
        owner.pem,
        owner.fingerprint,
      );
      return managedBucketTeardown(scope, (signal) =>
        boundedObjectSdk(signer, signal, wire.ownerFetcher),
      );
    },
    independentIntake() {
      return managedBucketOwnerIntake(
        {
          BERTH_OCI_TENANCY: scope.tenancy,
          BERTH_OCI_REGION: scope.region,
          BERTH_OCI_NAMESPACE: scope.namespace,
          BERTH_OCI_COMPARTMENT: scope.compartment,
          BERTH_MANAGED_OWNER_DATABASE_URL: url(managedBucketRoles.removal),
        },
        database,
      );
    },
    testRole(access: keyof typeof managedBucketRoles) {
      return new Client({ ...local, user: managedBucketRoles[access] });
    },
    admin,
    async close() {
      try {
        await clean();
      } finally {
        await admin.end();
      }
    },
  };
}
