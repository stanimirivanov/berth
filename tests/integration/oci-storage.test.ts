import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "pg";
import { qualifiedOciAllowances } from "../../contracts/oci-storage.ts";
import { ociStorageApi } from "../../src/application/oci-storage/api.ts";
import type { MonthlySubmission } from "../../src/application/oci-storage/contract.ts";
import {
  ownerEvidenceWriter,
  storageRepository,
} from "../../src/storage/postgres/oci-storage.ts";
import { onRequest } from "../../ui/functions/api/inventory/oci-storage.ts";

const tenancy = "ocid1.tenancy.oc1..allowancesfixture";
const legacySettled = "ocid1.tenancy.oc1..legacysettled";
const legacyPending = "ocid1.tenancy.oc1..legacypending";
const legacySlot = "2026-01-01T10:00:00.000Z";

test("one hourly claim survives duplicate delivery and a failed refresh preserves the prior reading", async () => {
  const port = Number(process.env.BERTH_TEST_POSTGRES_PORT);
  assert.ok(
    Number.isInteger(port) && port > 0 && port < 65536,
    "Set BERTH_TEST_POSTGRES_PORT to a fresh loopback database",
  );
  const config = {
    host: "127.0.0.1",
    port,
    database: "neondb",
    password: "berth-test-only",
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  };
  const admin = new Client({ ...config, user: "postgres" });
  const owner = new Client({ ...config, user: "neondb_owner" });
  const runtime = { ...config, user: "berth_oci_storage_runtime" };
  const restricted = new Client(runtime);
  const writerConfig = { ...config, user: "berth_oci_evidence_runtime" };
  const writer = new Client(writerConfig);
  try {
    await admin.connect();
    const existing = await admin.query(
      "SELECT 1 FROM pg_roles WHERE rolname = 'neondb_owner'",
    );
    if (!existing.rowCount) {
      await admin.query(
        "CREATE ROLE neondb_owner LOGIN NOINHERIT PASSWORD 'berth-test-only'",
      );
      await admin.query("GRANT CREATE ON DATABASE neondb TO neondb_owner");
    }
    await admin.query(
      "CREATE ROLE berth_oci_storage_runtime LOGIN NOINHERIT PASSWORD 'berth-test-only'",
    );
    await admin.query("CREATE ROLE berth_oci_storage_unrelated NOLOGIN");
    await owner.connect();
    await owner.query(await readFile("migrations/014_oci_storage.sql", "utf8"));
    await owner.query(
      "INSERT INTO berth_oci_allowances.storage (tenancy, attempted_at, settled, gap) VALUES" +
        " ($1, $3, true, 'response-time-unverified'), ($2, $3, false, 'oci-unavailable')",
      [legacySettled, legacyPending, legacySlot],
    );
    await owner.query(
      await readFile("migrations/015_oci_storage_provenance.sql", "utf8"),
    );
    await owner.query(
      await readFile("migrations/016_oci_monthly_usage.sql", "utf8"),
    );
    await admin.query(
      "CREATE ROLE berth_oci_evidence_runtime LOGIN NOINHERIT PASSWORD 'berth-test-only'",
    );
    await owner.query(
      await readFile("migrations/017_oci_owner_evidence.sql", "utf8"),
    );
    const unrelatedFunctions = await owner.query(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'berth_oci_allowances'
         AND has_function_privilege('berth_oci_storage_unrelated', p.oid, 'EXECUTE')`,
    );
    assert.deepEqual(unrelatedFunctions.rows, []);
    await restricted.connect();
    await assert.rejects(
      restricted.query("SELECT * FROM berth_oci_allowances.storage"),
      { code: "42501" },
    );
    await assert.rejects(
      restricted.query("DELETE FROM berth_oci_allowances.storage"),
      { code: "42501" },
    );
    const makeRepository = (target: string) =>
      storageRepository(
        target,
        {
          BERTH_OCI_STORAGE_DATABASE_URL:
            "postgresql://berth_oci_storage_runtime:fixture@ep-fixture.aws.neon.tech/neondb",
        },
        () => new Client(runtime),
      );
    const repository = makeRepository(tenancy);
    assert.deepEqual(await makeRepository(legacySettled).read(), {
      attemptedAt: legacySlot,
      gap: "response-time-unverified",
      reading: null,
      provenance: { lastSettledAttemptAt: legacySlot, pending: null },
    });
    assert.deepEqual(await makeRepository(legacyPending).read(), {
      attemptedAt: legacySlot,
      gap: "oci-unavailable",
      reading: null,
      provenance: {
        lastSettledAttemptAt: null,
        pending: { startedAt: null, overdueAt: null },
      },
    });
    assert.deepEqual(await repository.read(), {
      attemptedAt: null,
      gap: null,
      reading: null,
    });

    await owner.query(
      "GRANT SELECT ON berth_oci_allowances.storage TO berth_oci_storage_runtime",
    );
    await assert.rejects(repository.read(), /privilege boundary failed/);
    await owner.query(
      "REVOKE SELECT ON berth_oci_allowances.storage FROM berth_oci_storage_runtime",
    );

    // Keep the simulated slots in one UTC minute inside the database's live claim window.
    const fixtureTime = Math.floor(Date.now() / 60_000) * 60_000 - 30_000;
    const fixtureSlot = (seconds: number) =>
      new Date(fixtureTime + seconds * 1000).toISOString();
    const first = fixtureSlot(0);
    assert.deepEqual(
      (
        await Promise.all([repository.claim(first), repository.claim(first)])
      ).sort(),
      [false, true],
    );
    const reading = {
      usedBytes: 46_377,
      limitBytes: 20_000_000_000,
      source: "OCI",
      respondedAt: first,
      accountingCutoff: first,
      observedAt: first,
      expiresAt: new Date(Date.parse(first) + 2 * 3_600_000).toISOString(),
    } as const;
    await repository.finish(first, { gap: null, reading });
    assert.deepEqual(await repository.read(), {
      attemptedAt: first,
      gap: null,
      reading,
      provenance: { lastSettledAttemptAt: first, pending: null },
    });
    await repository.finish(first, {
      gap: "storage-coverage-unverified",
      reading: null,
    });
    assert.deepEqual(await repository.read(), {
      attemptedAt: first,
      gap: null,
      reading,
      provenance: { lastSettledAttemptAt: first, pending: null },
    });

    const browserToken = "b".repeat(40);
    const upstreamToken = "s".repeat(40);
    const origin = "https://berth.example";
    const pendingApi = ociStorageApi(
      upstreamToken,
      repository,
      async () => {
        throw Error("A saved read cannot collect");
      },
      "fixture-allowance-trigger",
    );
    const readSaved = () =>
      onRequest(
        {
          request: new Request(`${origin}/api/inventory/oci-storage`, {
            headers: { authorization: `Bearer ${browserToken}` },
          }),
          env: {
            BERTH_HISTORY_SITE_ORIGIN: origin,
            BERTH_HISTORY_ACCESS_TOKEN: browserToken,
            BERTH_OCI_STORAGE_UPSTREAM_TOKEN: upstreamToken,
            BERTH_OCI_STORAGE_NEON_ORIGIN:
              "https://berthocistorage200.compute.aws.neon.tech",
          },
        },
        (input, options) => pendingApi.fetch(new Request(input, options)),
      );

    // Simulate the next hourly slot without changing the database wall clock.
    await owner.query(
      "UPDATE berth_oci_allowances.storage SET attempted_at = attempted_at - interval '1 hour' WHERE tenancy = $1",
      [tenancy],
    );
    const next = fixtureSlot(1);
    assert.equal(await repository.claim(next), true);
    await repository.finish(first, { gap: "oci-unavailable", reading: null });
    const pendingResponse = await readSaved();
    assert.equal(pendingResponse.status, 200);
    const pending = await pendingResponse.json();
    assert.equal(pending.attemptedAt, next);
    assert.equal(pending.gap, null);
    assert.deepEqual(pending.reading, reading);
    assert.equal(pending.provenance?.lastSettledAttemptAt, first);
    const started = Date.parse(pending.provenance.pending.startedAt);
    const deadline = Date.parse(pending.provenance.pending.overdueAt);
    assert.ok(started >= Date.parse(next) && started <= Date.now());
    assert.equal(deadline - started, 10_000);
    assert.equal(
      pending.provenance.pending.previousObservationStale,
      undefined,
    );
    await assert.rejects(
      repository.finish(next, {
        gap: null,
        reading: { ...reading, expiresAt: "2099-01-01T00:00:00.000Z" },
      }),
      /Invalid OCI storage reading/,
    );
    assert.deepEqual(await (await readSaved()).json(), pending);

    await owner.query(
      `UPDATE berth_oci_allowances.storage
       SET attempted_at = attempted_at - interval '1 hour',
           claimed_at = clock_timestamp() - interval '10 seconds'
       WHERE tenancy = $1`,
      [tenancy],
    );
    const rollover = fixtureSlot(2);
    assert.equal(await repository.claim(rollover), true);
    await repository.finish(next, { gap: "oci-unavailable", reading: null });
    const replacement = await (await readSaved()).json();
    assert.equal(replacement.attemptedAt, rollover);
    assert.equal(replacement.gap, null);
    assert.deepEqual(replacement.reading, reading);
    assert.equal(replacement.provenance.lastSettledAttemptAt, first);
    assert.ok(replacement.provenance.pending.startedAt >= rollover);
    assert.equal(replacement.provenance.pending.previousObservationStale, true);

    // A rollover can replace a still-live claim near the next hour boundary.
    await owner.query(
      `UPDATE berth_oci_allowances.storage
       SET attempted_at = attempted_at - interval '1 hour',
           claimed_at = clock_timestamp()
       WHERE tenancy = $1`,
      [tenancy],
    );
    const inherited = fixtureSlot(3);
    assert.equal(await repository.claim(inherited), true);
    await repository.finish(rollover, {
      gap: "oci-unavailable",
      reading: null,
    });
    const inheritedSnapshot = await (await readSaved()).json();
    assert.equal(inheritedSnapshot.attemptedAt, inherited);
    assert.equal(inheritedSnapshot.gap, null);
    assert.deepEqual(inheritedSnapshot.reading, reading);
    assert.equal(inheritedSnapshot.provenance.lastSettledAttemptAt, first);
    assert.equal(
      inheritedSnapshot.provenance.pending.previousObservationStale,
      true,
    );

    await repository.finish(inherited, {
      gap: "oci-unavailable",
      reading: null,
    });
    assert.deepEqual(await repository.read(), {
      attemptedAt: inherited,
      gap: "oci-unavailable",
      reading,
      provenance: { lastSettledAttemptAt: inherited, pending: null },
    });
    const legacyReplacement = fixtureSlot(4);
    const migrated = makeRepository(legacyPending);
    assert.equal(await migrated.claim(legacyReplacement), true);
    const migratedSnapshot = await migrated.read();
    assert.equal(migratedSnapshot.provenance?.lastSettledAttemptAt, null);
    assert.partialDeepStrictEqual(migratedSnapshot.provenance?.pending, {
      previousObservationStale: true,
    });
    // Reopen the same-origin view after a simulated native delivery has settled.
    await owner.query(
      "UPDATE berth_oci_allowances.storage SET attempted_at = attempted_at - interval '1 hour' WHERE tenancy = $1",
      [tenancy],
    );
    const delivery = fixtureSlot(5);
    const date = new Date(fixtureTime);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    const periodStart = new Date(Date.UTC(year, month, 1)).toISOString();
    const periodEnd = new Date(Date.UTC(year, month + 1, 1)).toISOString();
    const monthly = {
      requests: {
        gap: null,
        reading: {
          sku: "B91627",
          used: 40_000,
          source: "OCI Usage API",
          coverage: "complete",
          periodStart,
          periodEnd,
          observedAt: delivery,
          respondedAt: delivery,
          reportedThrough: delivery,
          accountingCutoff: delivery,
          expiresAt: new Date(
            Math.min(
              Date.parse(delivery) + 24 * 3_600_000,
              Date.parse(periodEnd),
            ),
          ).toISOString(),
        },
      },
      outbound: { gap: "usage-coverage-unverified", reading: null },
    } satisfies MonthlySubmission;
    const api = ociStorageApi(
      upstreamToken,
      repository,
      async () => {
        const current = await repository.read();
        assert.equal(
          current.provenance?.pending?.previousObservationStale,
          undefined,
        );
        assert.equal(current.provenance?.lastSettledAttemptAt, inherited);
        return {
          gap: null,
          monthly,
          reading: {
            ...reading,
            observedAt: delivery,
            respondedAt: delivery,
            accountingCutoff: delivery,
            expiresAt: new Date(Date.parse(delivery) + 7_200_000).toISOString(),
          },
        };
      },
      "fixture-allowance-trigger",
    );
    assert.equal(
      (
        await api.fetch(
          new Request("https://fixture.test/scheduled", {
            method: "POST",
            headers: { "x-neon-trigger-invocation-id": "fixture-delivery" },
            body: JSON.stringify({
              version: 1,
              invocation_id: "fixture-delivery",
              trigger: { type: "schedule", id: "fixture-allowance-trigger" },
              data: { scheduled_at: delivery },
            }),
          }),
        )
      ).status,
      200,
    );
    const response = await onRequest(
      {
        request: new Request(`${origin}/api/inventory/oci-storage`, {
          headers: { authorization: `Bearer ${browserToken}` },
        }),
        env: {
          BERTH_HISTORY_SITE_ORIGIN: origin,
          BERTH_HISTORY_ACCESS_TOKEN: browserToken,
          BERTH_OCI_STORAGE_UPSTREAM_TOKEN: upstreamToken,
          BERTH_OCI_STORAGE_NEON_ORIGIN:
            "https://berthocistorage200.compute.aws.neon.tech",
        },
      },
      (input, options) => api.fetch(new Request(input, options)),
    );
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    assert.equal(snapshot.attemptedAt, delivery);
    assert.equal(snapshot.reading.usedBytes, 46_377);
    assert.equal(snapshot.reading.accountingCutoff, delivery);
    assert.deepEqual(snapshot.provenance, {
      lastSettledAttemptAt: delivery,
      pending: null,
    });
    assert.deepEqual(snapshot.monthly, monthly);
    await assert.rejects(
      restricted.query(
        "SELECT berth_oci_allowances.finish_storage_base($1,$2,$3,$4)",
        [tenancy, delivery, null, null],
      ),
      { code: "42501" },
    );
    await assert.rejects(
      restricted.query(
        "SELECT berth_oci_allowances.retain_monthly_meter($1,$2,$3,$4)",
        ["requests", null, null, delivery],
      ),
      { code: "42501" },
    );
    await owner.query(
      "UPDATE berth_oci_allowances.storage SET attempted_at = attempted_at - interval '1 hour' WHERE tenancy = $1",
      [tenancy],
    );
    const update = fixtureSlot(6);
    assert.equal(await repository.claim(update), true);
    const reported = {
      ...monthly.requests.reading,
      used: 100,
      observedAt: update,
      respondedAt: update,
      reportedThrough: update,
      accountingCutoff: null,
      coverage: "partial",
      expiresAt: new Date(
        Math.min(Date.parse(update) + 7_200_000, Date.parse(periodEnd)),
      ).toISOString(),
    } as const;
    // Call the SQL boundary directly so independent validation still runs on untyped input.
    const invalidRequests = [
      {
        requests: {
          gap: "accounting-cutoff-unverified",
          reading: { ...reported, sku: "B88327" },
        },
        message: "Invalid monthly OCI reading",
      },
      {
        requests: { gap: "oci-unavailable", reading: reported },
        message: "Invalid monthly OCI outcome",
      },
      {
        requests: {
          gap: "accounting-cutoff-unverified",
          reading: { ...reported, accountingCutoff: update },
        },
        message: "Invalid monthly OCI reading",
      },
    ];
    for (const { requests, message } of invalidRequests) {
      await assert.rejects(
        restricted.query(
          "SELECT berth_oci_allowances.finish_storage($1,$2,$3,$4)",
          [
            tenancy,
            update,
            "oci-unavailable",
            { storage: null, monthly: { ...monthly, requests } },
          ],
        ),
        { message },
      );
    }
    const previous = await repository.read();
    assert.ok(previous.provenance?.pending);
    assert.deepEqual(previous.monthly, monthly);
    const reportedOutbound = {
      ...reported,
      sku: "B88327",
      used: 1_234,
    } as const;
    const provisional = {
      gap: "oci-unavailable",
      reading: null,
      monthly: {
        requests: { gap: "accounting-cutoff-unverified", reading: reported },
        outbound: {
          gap: "accounting-cutoff-unverified",
          reading: reportedOutbound,
        },
      },
    } as const;
    await repository.finish(update, provisional);
    const mixed = await (await readSaved()).json();
    assert.equal(mixed.gap, "oci-unavailable");
    assert.equal(mixed.reading.accountingCutoff, delivery);
    assert.deepEqual(mixed.monthly.requests, {
      gap: "accounting-cutoff-unverified",
      reading: monthly.requests.reading,
    });
    assert.deepEqual(mixed.monthly.outbound, provisional.monthly.outbound);
    assert.deepEqual(mixed.provenance, {
      lastSettledAttemptAt: update,
      pending: null,
    });

    await owner.query(
      "UPDATE berth_oci_allowances.storage SET attempted_at = attempted_at - interval '1 hour' WHERE tenancy = $1",
      [tenancy],
    );
    const latest = fixtureSlot(7);
    assert.equal(await repository.claim(latest), true);
    const beforeLateFinish = await repository.read();
    await repository.finish(update, provisional);
    assert.deepEqual(await repository.read(), beforeLateFinish);
    const noOutboundUsage = {
      gap: null,
      reading: {
        ...monthly.requests.reading,
        sku: "B88327",
        used: 0,
        observedAt: latest,
        respondedAt: latest,
      },
    } as const;
    await repository.finish(latest, {
      gap: "oci-unavailable",
      reading: null,
      monthly: {
        requests: { gap: "oci-unavailable", reading: null },
        outbound: noOutboundUsage,
      },
    });
    const retained = await (await readSaved()).json();
    assert.deepEqual(retained.monthly, {
      requests: { gap: "oci-unavailable", reading: monthly.requests.reading },
      outbound: noOutboundUsage,
    });
    assert.deepEqual(retained.provenance, {
      lastSettledAttemptAt: latest,
      pending: null,
    });

    const save = ownerEvidenceWriter(
      tenancy,
      {
        BERTH_OCI_EVIDENCE_DATABASE_URL:
          "postgresql://berth_oci_evidence_runtime:fixture@ep-fixture.aws.neon.tech/neondb",
      },
      () => new Client(writerConfig),
    );
    const accountUntil = Date.now() + 3_600_000;
    const observedAt = new Date(Date.now() - 1_000).toISOString();
    const submission = {
      meter: "storage",
      tenancy,
      coverage: "complete",
      unit: "bytes",
      amount: "16500123456",
      zeroVerified: false,
      source: "owner",
      evidenceSource: "oci-console",
      observedAt,
      accountingCutoff: observedAt,
      expiresAt: new Date(accountUntil).toISOString(),
    } as const;
    await writer.connect();
    await assert.rejects(
      writer.query("SELECT berth_oci_allowances.storage_snapshot($1)", [
        tenancy,
      ]),
      { code: "42501" },
    );
    await assert.rejects(
      restricted.query(
        "SELECT berth_oci_allowances.save_owner_evidence($1,$2,$3)",
        [tenancy, new Date(accountUntil), submission],
      ),
      { code: "42501" },
    );
    await assert.rejects(
      writer.query(
        "SELECT berth_oci_allowances.save_owner_evidence($1,$2,$3)",
        [tenancy, new Date(accountUntil), { ...submission, amount: "0" }],
      ),
      { message: "Invalid owner allowance evidence" },
    );
    assert.equal(await save(submission, accountUntil), true);
    assert.equal(await save(submission, accountUntil), true);
    assert.equal(
      await save({ ...submission, amount: "16500123457" }, accountUntil),
      false,
    );
    assert.equal(
      await save(
        { ...submission, observedAt: new Date().toISOString() },
        accountUntil,
      ),
      false,
    );
    const { tenancy: _scope, ...projected } = submission;
    assert.deepEqual((await repository.read()).ownerEvidence, {
      storage: projected,
    });
    assert.deepEqual(
      qualifiedOciAllowances(await repository.read(), Date.now()).storage,
      projected,
    );
    assert.equal(
      qualifiedOciAllowances(await repository.read(), accountUntil).storage,
      null,
    );
    await owner.query(
      "UPDATE berth_oci_allowances.storage SET attempted_at = attempted_at - interval '1 hour' WHERE tenancy = $1",
      [tenancy],
    );
    const nextCollection = new Date().toISOString();
    assert.equal(await repository.claim(nextCollection), true);
    await repository.finish(nextCollection, {
      gap: "oci-unavailable",
      reading: null,
    });
    assert.deepEqual((await repository.read()).ownerEvidence, {
      storage: projected,
    });
  } finally {
    await Promise.all([
      writer.end(),
      restricted.end(),
      owner.end(),
      admin.end(),
    ]);
  }
});
