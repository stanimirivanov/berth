import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  verify,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import {
  bucketReviewFixtureReader,
  fixtureBucketScope,
} from "../../scripts/bucket-review-fixtures.ts";
import { bucketProvisioning } from "../../src/application/bucket-provisioning/provisioning.ts";
import type { HostedPostgresConfig } from "../../src/application/retained-trial-ledger/hosted-postgres.ts";
import { managedBucketEvidence } from "../../src/managed-bucket/evidence.ts";
import { managedBucketHost } from "../../src/managed-bucket/host.ts";
import { managedBucketOwnerIntake } from "../../src/managed-bucket/owner-intake.ts";
import {
  boundedObjectSdk,
  managedBucketPageLimit,
} from "../../src/providers/oci/client.ts";
import { managedBucketTeardown } from "../../src/providers/oci/managed-teardown.ts";
import { storageEvidenceSigner } from "../../src/providers/oci/storage-evidence.ts";
import { postgresBucketProvisioning } from "../../src/storage/postgres/bucket-provisioning.ts";
import {
  managedBucketAllowanceSnapshot,
  managedBucketConnection,
  managedBucketDatabaseConfig,
  managedBucketRoles,
} from "../../src/storage/postgres/managed-bucket-database.ts";
import { fixtureRetryOwner } from "./bucket-provisioning.ts";

export const managedFixtureOrigin =
  "https://berthbucket241.compute.aws.neon.tech";
export const managedFixtureRead = "managed-read-fixture-only".repeat(2);
export const managedFixtureAction = "managed-action-fixture-only".repeat(2);
export const managedFixtureSetupTarget = "managed-setup-target-fixture-only";
export const managedFixtureTrigger = "managed-schedule-fixture";
export const managedFixtureScope = fixtureBucketScope;
const scope = managedFixtureScope;
const password = "berth-test-only";
const importerRole = "berth_request_importer";
const setupVerificationRole = managedBucketRoles.setupVerification;
const cutoverChecks = {
  hostedTriggersStopped: true,
  queuedDeliveriesDrained: true,
  executorRoutesStopped: true,
  retryChecksStopped: true,
  continuationsStopped: true,
  ownerRunsStopped: true,
  inventoryComplete: true,
  reservesVerified: true,
};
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

/** A protocol fixture at the signed fetch boundary with lost responses and retained versions. */
function managedWire(hostedKey: KeyObject, ownerKey: KeyObject) {
  const calls: string[] = [];
  const refreshCalls: string[] = [];
  const ownerCalls: string[] = [];
  const failures: unknown[] = [];
  const behavior = {
    loseCreate: false,
    loseDelete: false,
    rejectCreate: false,
    versions: false,
  };
  const refresh = {
    compartments: [
      {
        id: scope.compartment,
        compartmentId: scope.tenancy,
        lifecycleState: "ACTIVE",
      },
    ],
    discoveryStatus: 200,
    listingHeader: {} as Record<string, string>,
    listingStatus: 200,
    badNamespace: false,
  };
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
      if (init.cache === "no-store") {
        assert.equal(actor, "hosted");
        assert.equal(init.method, "GET");
        assert.equal(init.body, undefined);
        verifySignature(publicKey, url, init);
        assert.match(
          new Headers(init.headers).get("authorization") ?? "",
          new RegExp(`keyId="${scope.tenancy}/${hostedUser}/`),
        );
        const compartment = url.searchParams.get("compartmentId");
        const headers = {
          date: new Date().toUTCString(),
          "opc-request-id": `refresh/${refreshCalls.length}`,
        };
        if (url.pathname === "/20160918/compartments") {
          refreshCalls.push("discovery");
          assert.equal(
            url.origin,
            `https://identity.${scope.region}.oci.oraclecloud.com`,
          );
          assert.deepEqual(Object.fromEntries(url.searchParams), {
            compartmentId: scope.tenancy,
            compartmentIdInSubtree: "true",
            accessLevel: "ANY",
            limit: String(managedBucketPageLimit),
          });
          return Response.json(refresh.compartments, {
            status: refresh.discoveryStatus,
            headers,
          });
        }
        assert.equal(url.origin, `https://${regionHost}`);
        assert.equal(url.pathname, bucketRoot);
        assert.ok(
          compartment &&
            (compartment === scope.tenancy ||
              refresh.compartments.some(
                (row) =>
                  row.id === compartment && row.lifecycleState === "ACTIVE",
              )),
        );
        refreshCalls.push(compartment);
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          compartmentId: compartment,
          limit: String(managedBucketPageLimit),
        });
        const items =
          compartment === scope.tenancy
            ? [
                {
                  name: "Fixture.RootCollision",
                  compartmentId: compartment,
                  namespace: refresh.badNamespace ? "foreign" : scope.namespace,
                },
              ]
            : [];
        return Response.json(items, {
          status: refresh.listingStatus,
          headers: { ...headers, ...refresh.listingHeader },
        });
      }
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
        if (behavior.rejectCreate) return new Response(null, { status: 502 });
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
    refreshCalls,
    refresh,
    ownerCalls,
    failures,
    fetcher,
    ownerFetcher,
    behavior,
    id,
  };
}

/** Install the same access matrix and allowance migrations on disposable local PostgreSQL. */
export async function managedHostingFixture(includeLegacy = false) {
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
  let createdLegacyRuntime = false;

  /** Remove only the dedicated fixture schemas and roles created on the disposable database. */
  async function clean() {
    await admin.query("RESET ROLE");
    await admin.query(
      "DROP SCHEMA berth_setup_control, berth_request_activity, berth_bucket, berth_oci_allowances CASCADE",
    );
    await admin.query(
      `DROP ROLE ${[...Object.values(managedBucketRoles), ...collectorRoles, importerRole].join(", ")}`,
    );
    if (includeLegacy) {
      await admin.query(
        "DROP SCHEMA berth_retry, berth_inventory, berth_usage, berth_executor, berth_ledger CASCADE",
      );
      await admin.query(
        "DROP ROLE berth_retry_action, berth_inventory_reader, berth_inventory_recorder",
      );
      if (createdLegacyRuntime) await admin.query("DROP ROLE berth_runtime");
    }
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
        "CREATE ROLE neondb_owner NOLOGIN CREATEROLE; GRANT CREATE ON DATABASE neondb TO neondb_owner",
      );
    for (const role of collectorRoles)
      await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT`);
    if (includeLegacy) {
      createdLegacyRuntime =
        (
          await admin.query(
            "SELECT FROM pg_roles WHERE rolname = 'berth_runtime'",
          )
        ).rowCount === 0;
      if (createdLegacyRuntime)
        await admin.query("CREATE ROLE berth_runtime NOLOGIN");
    }
    await admin.query("SET ROLE neondb_owner");
    if (includeLegacy) {
      for (const name of [
        "001_trial",
        "002_executor",
        "003_usage",
        "004_admission",
        "005_functions_exception",
        "006_free_functions_policy",
        "007_bounded_allowance_exception",
        "008_operation_history",
        "009_managed_inventory",
        "010_inventory_evidence",
        "011_retry_reconciliation",
        "012_retry_continuation",
      ]) {
        await admin.query(
          await readFile(new URL(`${name}.sql`, origin), "utf8"),
        );
      }
    }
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
      "024_bucket_name_refresh",
      "025_managed_bucket_name_refresh_access",
      "026_managed_name_refresh_eligibility",
      "027_managed_request_activity",
      "028_setup_target_activation",
      "029_bucket_execution_start",
      "030_setup_operation_readiness",
      "031_held_oci_setup_verification",
      "032_oci_setup_activation",
    ]) {
      await admin.query(await readFile(new URL(`${name}.sql`, origin), "utf8"));
    }
    for (const role of [...Object.values(managedBucketRoles), importerRole])
      await admin.query(`ALTER ROLE ${role} LOGIN PASSWORD '${password}'`);
  } catch (error) {
    await admin.end();
    throw error;
  }

  const credentials = fixtureCredentials();
  const owner = fixtureCredentials();
  const wire = managedWire(credentials.publicKey, owner.publicKey);
  const pendingWork = new Set<Promise<void>>();
  let drained = false;

  /** A Pages abort may release its caller before the underlying managed work settles. */
  function trackWork<T>(work: Promise<T>): Promise<T> {
    const finished = work.then(
      () => undefined,
      () => undefined,
    );
    pendingWork.add(finished);
    void finished.then(() => pendingWork.delete(finished));
    return work;
  }

  /** Constrain intercepted drivers to the loopback fixture and track their actual lifetime. */
  const database = (config: HostedPostgresConfig) => {
    if (drained) throw Error("Managed fixture is closed");
    const client = new Client({
      ...config,
      ...local,
      ssl: false,
      enableChannelBinding: false,
    });
    void trackWork(new Promise<void>((resolve) => client.once("end", resolve)));
    return client;
  };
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
  const env = {
    BERTH_OCI_TENANCY: scope.tenancy,
    BERTH_OCI_NAMESPACE: scope.namespace,
    BERTH_OCI_REGION: scope.region,
    BERTH_OCI_COMPARTMENT: scope.compartment,
    BERTH_OCI_FREE_PLAN_EVIDENCE: JSON.stringify(saved.account),
    BERTH_OCI_USER: hostedUser,
    BERTH_OCI_KEY: credentials.pem,
    BERTH_OCI_FINGERPRINT: credentials.fingerprint,
    BERTH_MANAGED_READ_TOKEN: managedFixtureRead,
    BERTH_MANAGED_ACTION_TOKEN: managedFixtureAction,
    BERTH_MANAGED_RETRY_OWNER_CREDENTIAL: fixtureRetryOwner,
    BERTH_MANAGED_TRIGGER_ID: managedFixtureTrigger,
    BERTH_SETUP_TARGET_TOKEN: managedFixtureSetupTarget,
    BERTH_SETUP_OPERATION_READINESS: undefined as string | undefined,
    BERTH_SETUP_TARGET_DATABASE_URL: url(managedBucketRoles.activation),
    BERTH_SETUP_VERIFICATION_DATABASE_URL: url(setupVerificationRole),
    BERTH_MANAGED_READ_DATABASE_URL: url(managedBucketRoles.read),
    BERTH_MANAGED_WRITE_DATABASE_URL: url(managedBucketRoles.write),
    BERTH_MANAGED_SETTLEMENT_DATABASE_URL: url(managedBucketRoles.settlement),
    BERTH_MANAGED_ALLOWANCE_DATABASE_URL: url(managedBucketRoles.allowance),
  };

  /** Register an owner-attested synthetic source alias in the disposable database. */
  async function registerActivity(source: string, kind = "retained") {
    await admin.query("SELECT berth_request_activity.register($1, $2, $3)", [
      scope.tenancy,
      source,
      kind,
    ]);
  }

  /** Publish normalized fixture evidence with the actual restricted importer login. */
  async function publishActivity(
    source: string,
    revision: number,
    options: {
      observedAt?: string;
      dispatches?: unknown[];
      reserves?: unknown[];
    } = {},
  ) {
    const importer = new Client({ ...local, user: importerRole });
    await importer.connect();
    try {
      const { rows } = await importer.query<{ result: string }>(
        "SELECT berth_request_activity.publish($1, $2, $3, $4, $5, $6) AS result",
        [
          scope.tenancy,
          source,
          revision,
          options.observedAt ?? new Date().toISOString(),
          JSON.stringify(options.dispatches ?? []),
          JSON.stringify(options.reserves ?? []),
        ],
      );
      return rows[0]?.result;
    } finally {
      await importer.end();
    }
  }

  /** Supply dates and all writer checks through the owner-only cutover entry point. */
  async function attestActivity(checks = cutoverChecks, checkedAt?: string) {
    await admin.query(
      "SELECT berth_request_activity.attest($1, COALESCE($3::timestamptz, clock_timestamp()), $2)",
      [scope.tenancy, checks, checkedAt],
    );
  }

  try {
    await registerActivity("fixture-journal");
    await publishActivity("fixture-journal", 1);
    await attestActivity();
  } catch (error) {
    await clean();
    await admin.end();
    throw error;
  }

  /** Settle fixture-only terminal proof against the real retained Retry ledger. */
  async function retainTerminalCreateProof(operation: string) {
    const connect = (role: "read" | "write" | "settlement" | "allowance") =>
      managedBucketConnection(
        role,
        managedBucketDatabaseConfig(role, url(managedBucketRoles[role])),
        database,
      );
    const store = postgresBucketProvisioning(
      {
        read: connect("read"),
        write: connect("write"),
        settlement: connect("settlement"),
        async removal() {
          throw Error("No removal connection in the Retry fixture");
        },
      },
      scope,
      undefined,
      { nameRefresh: true, requestActivity: true },
    );
    const evidence = managedBucketEvidence(
      scope,
      env,
      () => managedBucketAllowanceSnapshot(connect("allowance"), scope.tenancy),
      store.nameRefresh.observe,
    );
    const workflow = bucketProvisioning(scope, evidence.bucketReview, store);
    const now = Date.now();
    const reservation = await store.retry.begin(operation, {
      id: randomUUID(),
      issuedAt: now,
      expiresAt: now + 300_000,
    });
    assert.ok(reservation);
    return store.retry.finish(
      operation,
      reservation,
      { kind: "create-cannot-complete", dispatch: reservation.source },
      workflow.qualifies,
    );
  }

  return {
    wire,
    retainTerminalCreateProof,
    registerActivity,
    publishActivity,
    attestActivity,
    restart(
      overrides: Partial<Record<keyof typeof env, string | undefined>> = {},
    ) {
      const host = managedBucketHost(
        { ...env, ...overrides },
        { database, oci: wire.fetcher },
      );
      return { fetch: (request: Request) => trackWork(host.fetch(request)) };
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
    testSetupVerification() {
      return new Client({ ...local, user: setupVerificationRole });
    },
    testOwner() {
      return new Client({ ...local, user: "postgres" });
    },
    admin,
    async close() {
      try {
        while (pendingWork.size > 0) await Promise.all(pendingWork);
        drained = true;
        await clean();
      } finally {
        await admin.end();
      }
    },
  };
}
