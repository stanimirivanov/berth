import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  bucketApprovalPath,
  bucketCancellationPath,
  bucketReviewPath,
  bucketVerificationPath,
} from "../../contracts/bucket-review-path.ts";
import {
  bucketTeardownApprovalPath,
  bucketTeardownReviewPath,
} from "../../contracts/bucket-teardown.ts";
import { setupOciVerificationPath } from "../../contracts/setup-oci-verification.ts";
import type { OwnerTeardownEvidence } from "../../src/application/bucket-provisioning/owner-teardown-evidence.ts";
import { fixtureRetryOwner } from "../fixtures/bucket-provisioning.ts";
import {
  managedFixtureAction,
  managedFixtureOrigin,
  managedFixtureRead,
  managedFixtureScope,
  managedFixtureSetupTarget,
  managedFixtureTrigger,
  managedHostingFixture,
} from "../fixtures/managed-bucket-host.ts";

/** Emulate a signed native delivery and keep the browser credential out of the schedule path. */
function delivery(id: string = randomUUID(), trigger = managedFixtureTrigger) {
  return new Request(`${managedFixtureOrigin}/scheduled`, {
    method: "POST",
    headers: { "x-neon-trigger-invocation-id": id },
    body: JSON.stringify({
      version: 1,
      invocation_id: id,
      trigger: { type: "schedule", id: trigger },
      data: { scheduled_at: new Date().toISOString() },
    }),
  });
}

/** Match the closed server-to-server headers produced by the managed Pages boundary. */
function request(path: string, token = managedFixtureAction, body?: unknown) {
  const headers = {
    authorization: `Bearer ${token}`,
    origin: managedFixtureOrigin,
  };
  return body === undefined
    ? new Request(managedFixtureOrigin + path, { headers })
    : new Request(managedFixtureOrigin + path, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
}

const refreshPath = "/api/inventory/bucket-name-refresh";
type ManagedFixture = Awaited<ReturnType<typeof managedHostingFixture>>;

/** Start a deliberate owner attempt over the same API as the managed Pages surface. */
async function startRefresh(fixture: ManagedFixture) {
  const response = await fixture.restart().fetch(
    request(refreshPath, managedFixtureAction, {
      requestId: randomUUID(),
      mode: "standard",
    }),
  );
  assert.equal(response.status, 200);
  const started = await response.json();
  assert.equal(started.kind, "accepted");
  return started.id as string;
}

/** Advance each saved step through a freshly composed attested scheduler. */
async function completeRefresh(fixture: ManagedFixture) {
  const id = await startRefresh(fixture);
  for (const phase of [
    "name-refresh-pending",
    "name-refresh-pending",
    "name-refresh-complete",
  ]) {
    assert.deepEqual(await (await fixture.restart().fetch(delivery())).json(), {
      phase,
    });
  }
  return id;
}

test("a running managed handler reads replacement request evidence on its next review", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  await completeRefresh(fixture);
  const api = fixture.restart();
  const review = () =>
    api.fetch(request(`${bucketReviewPath}?name=Fixture.Revision`));
  const baseline = await (await review()).json();
  assert.equal(baseline.requests.status, "current");
  const stamp = new Date().toISOString();
  assert.equal(
    await fixture.publishActivity("fixture-journal", 2, {
      observedAt: stamp,
      dispatches: [
        {
          id: "fixture-revision-charge",
          dispatchedAt: stamp,
          chargedAt: stamp,
        },
      ],
    }),
    "published",
  );
  const revised = await (await review()).json();
  assert.equal(revised.requests.status, "current");
  assert.equal(revised.requests.unreported, baseline.requests.unreported + 1);

  const requestApproval = (plan: string) =>
    api.fetch(request(bucketApprovalPath, managedFixtureAction, { plan }));
  const saved = await (
    await api.fetch(request(`${bucketReviewPath}?name=Fixture.OtherRevision`))
  ).json();
  assert.equal((await requestApproval(revised.approval.id)).status, 200);
  assert.equal(
    await fixture.publishActivity("fixture-journal", 3, {
      dispatches: [
        {
          id: "fixture-revision-charge",
          dispatchedAt: stamp,
          chargedAt: stamp,
        },
      ],
      reserves: [{ id: "fixture-exhaustion", requests: 50_000, kind: "other" }],
    }),
    "published",
  );
  assert.equal((await requestApproval(saved.approval.id)).status, 409);
  assert.deepEqual(await (await api.fetch(delivery())).json(), {
    phase: "idle",
  });
  assert.deepEqual(fixture.wire.calls, []);
});

test("a malformed retained request projection leaves managed admission Unknown", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const api = fixture.restart();
  const review = async () => {
    const response = await api.fetch(
      request(`${bucketReviewPath}?name=Fixture.MalformedProjection`),
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await review()).requests.status, "current");

  await fixture.admin.query(`
    CREATE OR REPLACE FUNCTION berth_request_activity.projection(p_tenancy text, p_now timestamptz)
    RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      SELECT jsonb_build_object('coverageObservedAt', berth_request_activity.iso(p_now),
        'dispatches', '[]'::jsonb, 'activeReserves', '{}'::jsonb)
    $$
  `);
  assert.equal((await review()).requests.status, "unknown");

  const diagnostic = await api.fetch(
    request(refreshPath, managedFixtureAction, {
      requestId: randomUUID(),
      mode: "diagnostic",
    }),
  );
  assert.equal((await diagnostic.json()).reason, "cleanup-unverified");
  assert.deepEqual(fixture.wire.refreshCalls, []);
});

test("managed admission remains held until the owner re-attests complete stopped-writer evidence", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  await completeRefresh(fixture);
  const api = fixture.restart();
  const review = async (name: string) =>
    (await api.fetch(request(`${bucketReviewPath}?name=${name}`))).json();
  const approve = (id: string) =>
    api.fetch(request(bucketApprovalPath, managedFixtureAction, { plan: id }));
  const first = await review("Fixture.QueuedBeforeHold");
  const second = await review("Fixture.ReviewedBeforeHold");
  assert.equal((await approve(first.approval.id)).status, 200);

  await fixture.admin.query("SELECT berth_request_activity.hold($1)", [
    managedFixtureScope.tenancy,
  ]);
  assert.equal((await review("Fixture.Held")).requests.status, "unknown");
  assert.equal((await approve(second.approval.id)).status, 409);
  assert.deepEqual(await (await api.fetch(delivery())).json(), {
    phase: "idle",
  });
  assert.deepEqual(fixture.wire.calls, []);
  await assert.rejects(fixture.attestActivity(), /Cutover evidence incomplete/);

  await fixture.publishActivity("fixture-journal", 2);
  await fixture.admin.query("SET ROLE berth_request_importer");
  try {
    await assert.rejects(
      fixture.admin.query("SELECT berth_request_activity.hold($1)", [
        managedFixtureScope.tenancy,
      ]),
      { code: "42501" },
    );
    await assert.rejects(
      fixture.admin.query(
        "SELECT berth_request_activity.attest($1, clock_timestamp(), '{}')",
        [managedFixtureScope.tenancy],
      ),
      { code: "42501" },
    );
    await assert.rejects(
      fixture.admin.query("SELECT * FROM berth_request_activity.dispatch"),
      { code: "42501" },
    );
  } finally {
    await fixture.admin.query("RESET ROLE");
  }

  for (const access of ["read", "write"] as const) {
    const role = fixture.testRole(access);
    await role.connect();
    try {
      await assert.rejects(
        role.query(
          "SELECT berth_request_activity.publish($1, 'fixture-journal', 3, clock_timestamp(), '[]', '[]')",
          [managedFixtureScope.tenancy],
        ),
        { code: "42501" },
      );
      await assert.rejects(
        role.query("SELECT * FROM berth_request_activity.source"),
        { code: "42501" },
      );
    } finally {
      await role.end();
    }
  }

  await fixture.attestActivity();
  assert.deepEqual(await (await api.fetch(delivery())).json(), {
    phase: "created",
  });
  assert.deepEqual(fixture.wire.calls, ["create"]);
});

test("the owner cutover check must cover the last request activity publication under a hold", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const api = fixture.restart();
  const tenancy = managedFixtureScope.tenancy;
  await fixture.admin.query("SELECT berth_request_activity.hold($1)", [
    tenancy,
  ]);
  await fixture.publishActivity("fixture-journal", 2);
  const { rows } = await fixture.admin.query<{ checked: string }>(
    "SELECT clock_timestamp()::text AS checked",
  );
  const checkedAt = rows[0]?.checked;
  assert.ok(checkedAt);

  const observedAt = new Date().toISOString();
  await fixture.publishActivity("fixture-journal", 3, {
    observedAt,
    dispatches: [
      {
        id: "fixture-independent-cleanup",
        dispatchedAt: observedAt,
        chargedAt: null,
      },
    ],
  });
  await assert.rejects(
    fixture.attestActivity(undefined, checkedAt),
    /Attestation predates/,
  );

  const review = async () =>
    (
      await api.fetch(request(`${bucketReviewPath}?name=Fixture.FinalCutover`))
    ).json();
  assert.equal((await review()).requests.status, "unknown");
  await fixture.attestActivity();
  const { requests } = await review();
  assert.equal(requests.status, "current");
  assert.equal(requests.uncertain, 1);
});

test("rollover preserves uncertain requests and debits against active reserves across copied revisions", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  await completeRefresh(fixture);
  const api = fixture.restart();
  const review = async () =>
    (
      await api.fetch(request(`${bucketReviewPath}?name=Fixture.Rollover`))
    ).json();
  await fixture.registerActivity("fixture-copy");
  const now = new Date();
  const previousMonth = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 1000,
  ).toISOString();
  const unresolved = {
    id: "fixture-uncertain-put",
    dispatchedAt: previousMonth,
    chargedAt: null,
  };
  const debit = {
    id: "fixture-prior-debit",
    reserve: "fixture-active",
    dispatchedAt: previousMonth,
    chargedAt: previousMonth,
  };
  const reserves = [{ id: "fixture-active", requests: 40, kind: "cleanup" }];
  assert.equal(
    await fixture.publishActivity("fixture-copy", 1, {
      observedAt: previousMonth,
      dispatches: [unresolved, debit],
      reserves,
    }),
    "published",
  );
  assert.equal((await review()).requests.status, "unknown");
  await assert.rejects(fixture.attestActivity(), /Cutover evidence incomplete/);
  await assert.rejects(
    fixture.publishActivity("fixture-copy", 2, {
      dispatches: [debit],
      reserves,
    }),
    /Revision omitted retained request activity/,
  );
  await assert.rejects(
    fixture.publishActivity("fixture-copy", 2, {
      dispatches: [unresolved],
      reserves,
    }),
    /Revision omitted retained request activity/,
  );

  const revision = {
    observedAt: new Date().toISOString(),
    dispatches: [debit, unresolved],
    reserves,
  };
  assert.equal(
    await fixture.publishActivity("fixture-copy", 2, revision),
    "published",
  );
  assert.equal(
    await fixture.publishActivity("fixture-copy", 2, {
      ...revision,
      dispatches: [unresolved, debit],
    }),
    "replayed",
  );
  await fixture.publishActivity("fixture-journal", 2, revision);
  await fixture.attestActivity();
  const covering = (await review()).requests;
  assert.equal(covering.status, "current");
  assert.equal(covering.uncertain, 1);
  assert.equal(covering.reserved, 39);

  const changedReserve = [
    { id: "fixture-active", requests: 41, kind: "cleanup" },
  ];
  assert.equal(
    await fixture.publishActivity("fixture-copy", 2, {
      ...revision,
      reserves: changedReserve,
    }),
    "conflicting",
  );
  assert.equal((await review()).requests.status, "unknown");
  await assert.rejects(
    fixture.publishActivity("fixture-copy", 3, {
      ...revision,
      reserves: changedReserve,
    }),
    /Evidence correction requires owner authorization/,
  );
  assert.equal(
    await fixture.publishActivity("fixture-copy", 3, revision),
    "published",
  );
  assert.equal((await review()).requests.uncertain, 1);

  const future = await fixture.admin.query<{ usable: boolean }>(
    "SELECT berth_request_activity.facts($1, clock_timestamp() + interval '16 minutes') IS NOT NULL AS usable",
    [managedFixtureScope.tenancy],
  );
  assert.equal(future.rows[0]?.usable, false);
});

test("closed historical charges age out of the projection while relevant identity conflicts remain Unknown", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const now = new Date();
  const priorMonth = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 1000,
  ).toISOString();
  for (const source of ["fixture-closed-first", "fixture-closed-second"]) {
    await fixture.registerActivity(source);
    await fixture.publishActivity(source, 1, { observedAt: priorMonth });
    // Seed two already-settled snapshots whose combined size exceeds the projection bound.
    await fixture.admin.query(
      `INSERT INTO berth_request_activity.dispatch
        (tenancy, source, id, dispatched_at, charged_at, not_dispatched)
        SELECT $1, $2, $2 || '-' || number, $3, $3, false
        FROM generate_series(0, 50000) AS historical(number)`,
      [managedFixtureScope.tenancy, source, priorMonth],
    );
    await fixture.admin.query(
      "SELECT berth_request_activity.close_source($1, $2, 1)",
      [managedFixtureScope.tenancy, source],
    );
  }
  await fixture.publishActivity("fixture-journal", 2);
  await fixture.attestActivity();
  const api = fixture.restart();
  const review = async () =>
    (
      await api.fetch(request(`${bucketReviewPath}?name=Fixture.ClosedHistory`))
    ).json();
  assert.equal((await review()).requests.status, "current");

  const observedAt = new Date().toISOString();
  await fixture.publishActivity("fixture-journal", 3, {
    observedAt,
    dispatches: [
      {
        id: "fixture-closed-first-0",
        dispatchedAt: observedAt,
        chargedAt: observedAt,
      },
    ],
  });
  assert.equal((await review()).requests.status, "unknown");
});

test("diagnostic admission requires classified cleanup evidence independently of the monthly meter", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const api = fixture.restart();
  await fixture.admin.query(
    "UPDATE berth_oci_allowances.storage SET monthly = NULL",
  );
  await fixture.publishActivity("fixture-journal", 2, {
    reserves: [{ id: "fixture-unclassified-reserve", requests: 12 }],
  });
  const start = () =>
    api.fetch(
      request(refreshPath, managedFixtureAction, {
        requestId: randomUUID(),
        mode: "diagnostic",
      }),
    );
  const blocked = await (await start()).json();
  assert.equal(blocked.kind, "rejected");
  assert.equal(blocked.reason, "cleanup-unverified");

  const tenancy = managedFixtureScope.tenancy;
  const close = (revision: number) =>
    fixture.admin.query(
      "SELECT berth_request_activity.close_source($1, 'fixture-journal', $2)",
      [tenancy, revision],
    );
  await assert.rejects(close(2), /Unresolved or missing source evidence/);
  const observedAt = new Date().toISOString();
  await fixture.admin.query(
    "SELECT berth_request_activity.authorize_correction($1, 'fixture-journal', 3, $2, '[]', '[]')",
    [tenancy, observedAt],
  );
  await assert.rejects(
    fixture.publishActivity("fixture-journal", 3, {
      observedAt,
      reserves: [{ id: "fixture-unclassified-reserve", requests: 13 }],
    }),
    /Evidence correction requires owner authorization/,
  );
  assert.equal(
    await fixture.publishActivity("fixture-journal", 3, { observedAt }),
    "published",
  );
  await close(3);
  assert.equal((await (await start()).json()).kind, "accepted");
  assert.deepEqual(fixture.wire.refreshCalls, []);
});

test("an unclassified reserve leaves cleanup Unknown even when a managed cleanup reserve is active", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  await completeRefresh(fixture);
  const api = fixture.restart();
  const planned = await api.fetch(
    request(`${bucketReviewPath}?name=Fixture.CleanupCoverage`),
  );
  const { approval } = await planned.json();
  const approved = await api.fetch(
    request(bucketApprovalPath, managedFixtureAction, { plan: approval.id }),
  );
  assert.equal(approved.status, 200);
  await fixture.admin.query(
    "UPDATE berth_oci_allowances.storage SET monthly = NULL",
  );
  const diagnostic = async () =>
    (
      await api.fetch(
        request(refreshPath, managedFixtureAction, {
          requestId: randomUUID(),
          mode: "diagnostic",
        }),
      )
    ).json();
  assert.equal((await diagnostic()).reason, "cleanup-reserve-active");

  await fixture.publishActivity("fixture-journal", 2, {
    reserves: [{ id: "fixture-unclassified-reserve", requests: 12 }],
  });
  assert.equal((await diagnostic()).reason, "cleanup-unverified");
  assert.deepEqual(fixture.wire.calls, []);
});

test("co-located trial and archived Retry retain possible charges without inventing dispatch times", async (t) => {
  const fixture = await managedHostingFixture(true);
  t.after(() => fixture.close());
  const parent = randomUUID();
  const child = randomUUID();
  const parentPut = randomUUID();
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const scope = managedFixtureScope;
  const { admin } = fixture;

  await admin.query(
    `INSERT INTO berth_ledger.trials (
      operation, compartment, region, namespace, digest, bucket, started_at, expires_at,
      outcome, normal_used, cleanup_used, monitoring_limit, neon_limit, retry_slot_released
    ) VALUES
      ($1, $3, $4, $5, repeat('a',64), 'fixture-parent',
       clock_timestamp() - interval '5 hours', clock_timestamp() - interval '1 hour', 'needs-reconciliation', 2, 0, 20, 40, true),
      ($2, $3, $4, $5, repeat('b',64), 'fixture-child',
       clock_timestamp() - interval '2 hours', clock_timestamp() + interval '2 hours', 'active', 2, 1, 20, 40, false)`,
    [parent, child, scope.compartment, scope.region, scope.namespace],
  );
  for (const [operation, id, action, meter, basis] of [
    [parent, parentPut, "put_object", "normal", null],
    [child, randomUUID(), "inspect", "normal", "not-dispatched"],
    [child, randomUUID(), "inspect_cleanup", "cleanup", "provider-response"],
    [child, randomUUID(), "monitor", "monitoring", null],
  ]) {
    await admin.query(
      `WITH attempt AS (
         INSERT INTO berth_ledger.attempts (id, operation, action, generation, ordinal)
         VALUES (gen_random_uuid(), $1, $3, 1, 1) RETURNING id
       )
       INSERT INTO berth_ledger.requests (id, attempt, operation, generation, meter, mutation, reserved_at, outcome, basis)
       SELECT $2, attempt.id, $1, 1, $4, $3 = 'put_object', $5,
         CASE WHEN $6::text IS NULL THEN 'unresolved' ELSE 'rejected' END, $6 FROM attempt`,
      [operation, id, action, meter, at, basis],
    );
  }
  await admin.query(
    `INSERT INTO berth_retry.original_window_checks (operation, claim, generation, scope, started_at, deadline, used)
      VALUES ($1, gen_random_uuid(), 1, 'original-window', $2, $2::timestamptz + interval '5 seconds', 1)
    `,
    [parent, at],
  );
  await admin.query(
    `INSERT INTO berth_retry.reconciliations (operation, claim, generation, scope, started_at, deadline, used)
      VALUES ($1, gen_random_uuid(), 1, 'after-expiry', $3, $3::timestamptz + interval '5 seconds', 2),
        ($2, gen_random_uuid(), 1, 'original-window', $3, $3::timestamptz + interval '5 seconds', 1)`,
    [parent, child, at],
  );
  await fixture.registerActivity("fixture-production", "local-trial");
  await fixture.registerActivity("fixture-d1-backup", "synthetic");
  await fixture.publishActivity("fixture-journal", 2, {
    dispatches: [
      {
        id: `legacy-request-${createHash("sha256").update(parentPut).digest("hex")}`,
        reserve: `legacy-normal-${createHash("sha256").update(parent).digest("hex")}`,
        dispatchedAt: at,
        chargedAt: null,
      },
    ],
  });
  await fixture.attestActivity();
  await completeRefresh(fixture);
  const response = await fixture
    .restart()
    .fetch(request(`${bucketReviewPath}?name=Fixture.Legacy`));
  assert.equal(response.status, 200);
  const { requests } = await response.json();
  assert.equal(requests.status, "current");
  assert.equal(requests.uncertain, 6);
  assert.equal(requests.reserved, 197);
});

test("the signed managed schedule advances one bounded hierarchy step per delivery across restarts", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const id = await startRefresh(fixture);
  const firstDelivery = randomUUID();
  await fixture.restart().fetch(delivery(firstDelivery));
  await fixture.restart().fetch(delivery(firstDelivery));
  assert.deepEqual(fixture.wire.refreshCalls, ["discovery"]);
  for (const expected of [
    managedFixtureScope.tenancy,
    managedFixtureScope.compartment,
  ]) {
    const next = randomUUID();
    await Promise.all([
      fixture.restart().fetch(delivery(next)),
      fixture.restart().fetch(delivery(next)),
    ]);
    assert.equal(fixture.wire.refreshCalls.at(-1), expected);
  }
  assert.deepEqual(fixture.wire.refreshCalls, [
    "discovery",
    managedFixtureScope.tenancy,
    managedFixtureScope.compartment,
  ]);
  const status = await (
    await fixture.restart().fetch(request(`${refreshPath}?id=${id}`))
  ).json();
  assert.equal(status.attempt.phase, "complete");
  assert.equal(status.attempt.dispatches, 3);
  assert.equal(status.attempt.covered, 2);
  assert.equal(status.attempt.required, 2);
  assert.equal(status.attempt.observedAt, status.lastCompleteAt);
  assert.ok(status.lastCompleteAt);
  assert.equal(JSON.stringify(status).includes("Fixture.RootCollision"), false);
  assert.equal(JSON.stringify(status).includes("refresh/"), false);
  assert.deepEqual(fixture.wire.failures, []);
});

test("signed refreshes stop at the first coverage gap and retain the root in the eight-dispatch cap", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const { wire } = fixture;
  const { tenancy } = managedFixtureScope;
  const nested = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `ocid1.compartment.oc1..childfixture${index}`,
      compartmentId: index ? "ocid1.compartment.oc1..childfixture0" : tenancy,
      lifecycleState: "ACTIVE",
    }));
  const schedule = () => fixture.restart().fetch(delivery());
  const status = async (id: string) =>
    (
      await (
        await fixture.restart().fetch(request(`${refreshPath}?id=${id}`))
      ).json()
    ).attempt;

  const managed = wire.refresh.compartments;
  wire.refresh.compartments = [...managed, ...nested(6)];
  const overLimit = await startRefresh(fixture);
  await schedule();
  assert.equal((await status(overLimit)).gap, "listing-limit-exceeded");
  assert.equal((await status(overLimit)).required, 8);
  assert.deepEqual(wire.refreshCalls, ["discovery"]);

  wire.refresh.compartments = [
    ...managed,
    ...nested(5),
    {
      id: "ocid1.compartment.oc1..deletedfixture",
      compartmentId: tenancy,
      lifecycleState: "DELETED",
    },
  ];
  wire.refreshCalls.length = 0;
  const atLimit = await startRefresh(fixture);
  for (let step = 0; step < 8; step++) {
    await schedule();
    assert.equal(wire.refreshCalls.length, step + 1);
  }
  await schedule();
  const complete = await status(atLimit);
  assert.equal(complete.phase, "complete");
  assert.equal(complete.required, 7);
  assert.equal(complete.covered, 7);
  assert.equal(complete.dispatches, 8);
  assert.equal(wire.refreshCalls.length, 8);
  assert.deepEqual(wire.refreshCalls.slice(0, 3), [
    "discovery",
    tenancy,
    managedFixtureScope.compartment,
  ]);

  const compartments = wire.refresh.compartments;
  wire.refresh.compartments = nested(1);
  const missingTarget = await startRefresh(fixture);
  await schedule();
  assert.equal((await status(missingTarget)).gap, "invalid-reply");
  assert.equal((await status(missingTarget)).dispatches, 1);

  wire.refresh.compartments = [
    {
      id: "ocid1.compartment.oc1..childfixture0",
      compartmentId: "ocid1.compartment.oc1..orphanscope",
      lifecycleState: "ACTIVE",
    },
  ];
  const orphaned = await startRefresh(fixture);
  await schedule();
  assert.equal((await status(orphaned)).gap, "invalid-reply");
  assert.equal((await status(orphaned)).dispatches, 1);
  wire.refresh.compartments = compartments;

  wire.refresh.discoveryStatus = 403;
  const denied = await startRefresh(fixture);
  await schedule();
  assert.equal((await status(denied)).gap, "provider-failed");
  assert.equal((await status(denied)).dispatches, 1);
  wire.refresh.discoveryStatus = 200;

  wire.refresh.listingStatus = 403;
  const listingDenied = await startRefresh(fixture);
  await schedule();
  await schedule();
  await schedule();
  assert.equal((await status(listingDenied)).gap, "provider-failed");
  assert.equal((await status(listingDenied)).dispatches, 2);
  wire.refresh.listingStatus = 200;

  for (const { listingHeader, badNamespace, gap } of [
    {
      listingHeader: { "opc-next-page": "next-private-token" },
      badNamespace: false,
      gap: "paginated",
    },
    {
      listingHeader: { "opc-next-page": "" },
      badNamespace: false,
      gap: "invalid-reply",
    },
    {
      listingHeader: { "opc-request-id": "contains spaces" },
      badNamespace: false,
      gap: "invalid-reply",
    },
    {
      listingHeader: { date: "Sat, 01 Jan 2000 00:00:00 GMT" },
      badNamespace: false,
      gap: "invalid-reply",
    },
    { listingHeader: {}, badNamespace: true, gap: "invalid-reply" },
  ]) {
    wire.refresh.listingHeader = listingHeader as Record<string, string>;
    wire.refresh.badNamespace = badNamespace;
    const id = await startRefresh(fixture);
    const calls: number = wire.refreshCalls.length;
    await schedule();
    await schedule();
    await schedule();
    assert.equal((await status(id)).gap, gap);
    assert.equal((await status(id)).covered, 0);
    assert.equal((await status(id)).dispatches, 2);
    assert.equal(wire.refreshCalls.length, calls + 2);
  }
  assert.deepEqual(wire.failures, []);
});

test("saved plans and queued creation wait for settled retained name coverage", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const name = "Fixture.WaitingForCoverage";
  const api = fixture.restart();
  const review = () => api.fetch(request(`${bucketReviewPath}?name=${name}`));
  const initial = await completeRefresh(fixture);
  const plan = (await (await review()).json()).approval.id;
  const approve = () =>
    api.fetch(request(bucketApprovalPath, managedFixtureAction, { plan }));
  const scheduled = (id?: string) => fixture.restart().fetch(delivery(id));
  await startRefresh(fixture);
  const pending = await (await review()).json();
  assert.ok(pending.blockers.includes("name-unverified"));
  assert.equal(pending.approval, undefined);
  assert.equal((await approve()).status, 409);

  fixture.wire.refresh.discoveryStatus = 403;
  await scheduled();
  assert.equal((await approve()).status, 409);
  fixture.wire.refresh.discoveryStatus = 200;
  await completeRefresh(fixture);
  const approval = await approve();
  assert.equal(approval.status, 200);
  const operation = (await approval.json()).operation;
  const stored = await fixture.admin.query(
    "SELECT evidence FROM berth_bucket.plan WHERE id = $1",
    [plan],
  );
  assert.equal(stored.rows[0]?.evidence.bucket.refreshId, initial);

  const refresh = await startRefresh(fixture);
  const discovery = randomUUID();
  await scheduled(discovery);
  assert.deepEqual(fixture.wire.calls, []);
  await scheduled();
  assert.deepEqual(fixture.wire.calls, []);
  await scheduled();
  assert.deepEqual(fixture.wire.calls, []);
  assert.equal(
    (await (await api.fetch(request(`${refreshPath}?id=${refresh}`))).json())
      .attempt.phase,
    "complete",
  );
  await scheduled(discovery);
  assert.deepEqual(fixture.wire.calls, []);
  assert.deepEqual(await (await scheduled()).json(), { phase: "created" });

  const reconciliationRefresh = await startRefresh(fixture);
  const reconciliation = randomUUID();
  const previous = fixture.wire.refreshCalls.length;
  assert.deepEqual(await (await scheduled(reconciliation)).json(), {
    phase: "verified",
  });
  assert.deepEqual(await (await scheduled(reconciliation)).json(), {
    phase: "idle",
  });
  assert.equal(fixture.wire.refreshCalls.length, previous);
  const status = await (
    await api.fetch(request(`${refreshPath}?id=${reconciliationRefresh}`))
  ).json();
  assert.equal(status.attempt.dispatches, 0);
  const history = await (
    await api.fetch(request(`/api/history/${operation}`, managedFixtureRead))
  ).json();
  assert.equal(history.outcome, "succeeded");
});

/** Queue a real managed create under the owner's saved plan. */
async function queueManagedCreate(fixture: ManagedFixture, name: string) {
  const api = fixture.restart();
  const review = await api.fetch(request(`${bucketReviewPath}?name=${name}`));
  const { approval } = await review.json();
  assert.ok(approval);
  const approved = await api.fetch(
    request(bucketApprovalPath, managedFixtureAction, { plan: approval.id }),
  );
  assert.equal(approved.status, 200);
  const { operation } = await approved.json();
  return {
    operation: operation as string,
    cutoff: approval.executionExpiresAt,
  };
}

/** Leave one exact signed create unresolved without creating an OCI instance. */
async function interruptManagedCreate(fixture: ManagedFixture, name: string) {
  const queued = await queueManagedCreate(fixture, name);
  fixture.wire.behavior.rejectCreate = true;
  const first = await fixture.restart().fetch(delivery());
  assert.deepEqual(await first.json(), { phase: "needs-reconciliation" });
  assert.deepEqual(fixture.wire.calls, ["create"]);
  fixture.wire.behavior.rejectCreate = false;
  return queued;
}

/** Authenticate the Retry owner and send empty control requests with the Retry session. */
async function managedRetry(fixture: ManagedFixture, operation: string) {
  const base = `/api/retry/operations/${operation}`;
  const signedIn = await fixture.restart().fetch(
    new Request(`${managedFixtureOrigin}/api/retry/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${fixtureRetryOwner}` },
    }),
  );
  assert.equal(signedIn.status, 200);
  const { session } = await signedIn.json();
  return (suffix: string, method = "GET") =>
    fixture.restart().fetch(
      new Request(`${managedFixtureOrigin}${base}${suffix}`, {
        method,
        headers: { authorization: `Bearer ${session}` },
      }),
    );
}

test("an incomplete managed refresh blocks the queued first create", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  await completeRefresh(fixture);
  const { operation } = await queueManagedCreate(
    fixture,
    "Fixture.IncompleteCreate",
  );
  const id = await startRefresh(fixture);
  const schedule = () => fixture.restart().fetch(delivery());
  const history = async () =>
    (
      await fixture
        .restart()
        .fetch(request(`/api/history/${operation}`, managedFixtureRead))
    ).json();
  const queued = await history();
  assert.equal(queued.provisioning.state, "queued");
  assert.deepEqual(await (await schedule()).json(), {
    phase: "name-refresh-pending",
  });
  assert.deepEqual(fixture.wire.calls, []);
  fixture.wire.refresh.listingHeader = { "opc-next-page": "next" };
  assert.deepEqual(await (await schedule()).json(), {
    phase: "name-refresh-incomplete",
  });
  const status = await fixture
    .restart()
    .fetch(request(`${refreshPath}?id=${id}`));
  assert.equal((await status.json()).attempt.gap, "paginated");
  assert.deepEqual(await (await schedule()).json(), { phase: "idle" });
  const waiting = await history();
  assert.equal(waiting.provisioning.state, "waiting");
  assert.equal(waiting.expiresAt, queued.expiresAt);
  assert.deepEqual(fixture.wire.calls, []);
  assert.deepEqual(fixture.wire.failures, []);
});

for (const outcome of ["incomplete", "complete"] as const) {
  test(`queued managed Retry requalifies within its saved cutoff after ${outcome} refresh`, async (t) => {
    const fixture = await managedHostingFixture();
    t.after(() => fixture.close());
    await completeRefresh(fixture);
    const { operation, cutoff } = await interruptManagedCreate(
      fixture,
      "Fixture.RetryRefresh",
    );
    const proof = await fixture.retainTerminalCreateProof(operation);
    assert.equal(proof?.stage, "completed");
    const retry = await managedRetry(fixture, operation);
    const continuation = async () => (await retry("/continuation")).json();
    const schedule = () => fixture.restart().fetch(delivery());
    const queued = await continuation();
    assert.equal(queued.scope, "original-window");
    assert.equal(queued.stage, "continuing-provisioning");
    assert.equal(queued.creationCutoff, cutoff);
    await startRefresh(fixture);
    assert.deepEqual(await (await schedule()).json(), {
      phase: "name-refresh-pending",
    });
    assert.deepEqual(await continuation(), queued);
    assert.deepEqual(fixture.wire.calls, ["create"]);
    if (outcome === "incomplete") {
      fixture.wire.refresh.listingHeader = { "opc-next-page": "next" };
    } else {
      assert.deepEqual(await (await schedule()).json(), {
        phase: "name-refresh-pending",
      });
    }
    assert.deepEqual(await (await schedule()).json(), {
      phase: `name-refresh-${outcome}`,
    });
    assert.deepEqual(await continuation(), queued);
    assert.deepEqual(fixture.wire.calls, ["create"]);
    if (outcome === "incomplete") {
      assert.deepEqual(await (await schedule()).json(), { phase: "idle" });
      assert.equal((await continuation()).reason, "execution-stopped");
      assert.deepEqual(fixture.wire.calls, ["create"]);
    } else {
      assert.deepEqual(await (await schedule()).json(), { phase: "created" });
      assert.deepEqual(await continuation(), queued);
      assert.deepEqual(await (await schedule()).json(), { phase: "verified" });
      assert.equal((await continuation()).stage, "completed");
      assert.deepEqual(fixture.wire.calls, ["create", "create", "get"]);
    }
    assert.deepEqual(fixture.wire.failures, []);
  });
}

test("new retained name evidence invalidates an after-expiry Retry proposal and queued approval", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  await completeRefresh(fixture);
  const { operation } = await interruptManagedCreate(
    fixture,
    "Fixture.ExpiredRetryRefresh",
  );
  // Age the original execution window while the independent allowance and name receipts remain fresh.
  const moved = await fixture.admin.query(
    `UPDATE berth_bucket.plan p SET reviewed_at = p.reviewed_at - interval '16 minutes',
       execution_expires_at = clock_timestamp() - interval '1 second'
       FROM berth_bucket.operation o WHERE o.plan = p.id AND o.id = $1`,
    [operation],
  );
  assert.equal(moved.rowCount, 1);
  await fixture.retainTerminalCreateProof(operation);
  const retry = await managedRetry(fixture, operation);
  const continuation = async () => (await retry("/continuation")).json();
  const proposal = await continuation();
  assert.equal(proposal.stage, "waiting-for-approval");
  await completeRefresh(fixture);
  const stale = await retry(`/proposals/${proposal.proposal}/approve`, "POST");
  assert.equal(stale.status, 409);
  assert.equal((await continuation()).reason, "preparation-changed");

  await fixture.retainTerminalCreateProof(operation);
  const replacement = await continuation();
  assert.equal(replacement.stage, "waiting-for-approval");
  assert.notEqual(replacement.proposal, proposal.proposal);
  const approval = await retry(
    `/proposals/${replacement.proposal}/approve`,
    "POST",
  );
  assert.equal(approval.status, 200);
  assert.equal((await continuation()).progress, "executing");
  await completeRefresh(fixture);
  const scheduled = await fixture.restart().fetch(delivery());
  assert.deepEqual(await scheduled.json(), { phase: "idle" });
  const stopped = await continuation();
  assert.equal(stopped.continuation, replacement.proposal);
  assert.equal(stopped.reason, "execution-stopped");
  assert.deepEqual(fixture.wire.calls, ["create"]);
  assert.deepEqual(fixture.wire.failures, []);
});

test("managed owner starts a durable name refresh and reads its saved status", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const api = fixture.restart();
  const refresh = "/api/inventory/bucket-name-refresh";
  const start = { requestId: "owner-deliberate-refresh", mode: "standard" };
  assert.equal(
    (await api.fetch(request(refresh, managedFixtureRead, start))).status,
    401,
  );
  assert.equal(
    (await api.fetch(request(refresh, managedFixtureRead))).status,
    401,
  );
  assert.deepEqual(await (await api.fetch(request(refresh))).json(), {
    attempt: null,
    lastCompleteAt: null,
    diagnosticEligible: false,
  });
  const result = await api.fetch(request(refresh, managedFixtureAction, start));
  assert.equal(result.status, 200);
  const started = await result.json();
  assert.equal(started.kind, "accepted");
  assert.match(started.id, /^[0-9a-f-]{36}$/);
  const restarted = fixture.restart();
  assert.deepEqual(
    await (
      await restarted.fetch(request(refresh, managedFixtureAction, start))
    ).json(),
    started,
  );
  const status = await (
    await restarted.fetch(request(`${refresh}?id=${started.id}`))
  ).json();
  assert.equal(status.attempt.id, started.id);
  assert.equal(status.attempt.phase, "pending");
  assert.equal(status.attempt.dispatches, 0);
  assert.equal(status.attempt.required, null);
  assert.equal(status.attempt.covered, 0);
  assert.equal(status.attempt.observedAt, null);
  assert.equal(status.attempt.gap, null);
  assert.equal(status.lastCompleteAt, null);
  assert.deepEqual(fixture.wire.calls, []);
});

test("managed host authorizes against database evidence and completes exactly one signed lifecycle", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const api = fixture.restart();
  const reviewOf = (name: string) =>
    request(`${bucketReviewPath}?name=${name}`);
  const name = "Fixture.Hosted";
  assert.equal((await api.fetch(request("/api/inventory"))).status, 401);
  assert.equal(
    (
      await api.fetch(
        request(`${bucketReviewPath}?name=${name}`, managedFixtureRead),
      )
    ).status,
    401,
  );
  assert.equal(
    (await api.fetch(request("/api/owner-teardown-evidence"))).status,
    404,
  );
  assert.equal(
    (await api.fetch(delivery(undefined, "incorrect-trigger"))).status,
    400,
  );
  assert.equal(
    (
      await api.fetch(
        new Request(`${managedFixtureOrigin}/scheduled`, { method: "POST" }),
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await fixture
        .restart({ BERTH_MANAGED_READ_TOKEN: managedFixtureAction })
        .fetch(request("/api/inventory", managedFixtureRead))
    ).status,
    503,
  );
  assert.equal(
    (
      await fixture
        .restart({
          BERTH_MANAGED_READ_DATABASE_URL:
            "postgresql://postgres@localhost/neondb",
        })
        .fetch(request("/api/inventory", managedFixtureRead))
    ).status,
    503,
  );
  const initial = await (await api.fetch(reviewOf(name))).json();
  assert.ok(initial.blockers.includes("name-unverified"));
  assert.equal(initial.approval, undefined);
  await completeRefresh(fixture);
  assert.deepEqual(
    await (await api.fetch(reviewOf("Fixture.RootCollision"))).json(),
    { kind: "collision", name: "Fixture.RootCollision" },
  );

  await fixture.registerActivity("fixture-missing-journal");
  const missingActivity = await api.fetch(reviewOf(name));
  assert.ok(
    (await missingActivity.json()).blockers.includes(
      "request-accounting-unverified",
    ),
  );
  assert.deepEqual(fixture.wire.calls, []);
  await fixture.publishActivity("fixture-journal", 2);
  await fixture.publishActivity("fixture-missing-journal", 1);
  await fixture.attestActivity();

  await fixture.admin.query(
    "GRANT EXECUTE ON FUNCTION berth_oci_allowances.storage_snapshot(text) TO berth_bucket_allowance_reader WITH GRANT OPTION",
  );
  try {
    const response = await fixture.restart().fetch(reviewOf(name));
    assert.equal(response.status, 200);
    const blocked = await response.json();
    assert.ok(blocked.blockers.includes("storage-unverified"));
    assert.equal(blocked.approval, undefined);
    assert.deepEqual(fixture.wire.calls, []);
  } finally {
    await fixture.admin.query(
      "REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION berth_oci_allowances.storage_snapshot(text) FROM berth_bucket_allowance_reader",
    );
  }

  const review = await api.fetch(reviewOf(name));
  assert.equal(review.status, 200);
  const plan = await review.json();
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.limits.operation, 160);
  assert.equal(plan.limits.cleanup, 40);
  assert.ok(plan.approval.id);
  const approvals = await Promise.all(
    [api, fixture.restart()].map((host) =>
      host.fetch(
        request(bucketApprovalPath, managedFixtureAction, {
          plan: plan.approval.id,
        }),
      ),
    ),
  );
  assert.ok(approvals.every((response) => response.status === 200));
  const [first, replay] = approvals;
  assert.ok(first && replay);
  const { operation } = await first.json();
  assert.equal((await replay.json()).operation, operation);
  const id = randomUUID();
  await fixture.admin.query(
    "GRANT UPDATE (removed_at) ON berth_bucket.operation TO berth_bucket_writer",
  );
  assert.equal((await fixture.restart().fetch(delivery(id))).status, 503);
  await fixture.admin.query(
    "REVOKE UPDATE (removed_at) ON berth_bucket.operation FROM berth_bucket_writer",
  );
  await fixture.admin.query(
    "GRANT INSERT (plan) ON berth_bucket.operation TO berth_bucket_settlement",
  );
  assert.equal((await fixture.restart().fetch(delivery(id))).status, 503);
  await fixture.admin.query(
    "REVOKE INSERT (plan) ON berth_bucket.operation FROM berth_bucket_settlement",
  );
  for (const capability of [
    "USAGE ON SCHEMA berth_bucket TO berth_bucket_writer",
    "SELECT ON berth_bucket.operation TO berth_bucket_writer",
    "INSERT (plan) ON berth_bucket.operation TO berth_bucket_writer",
  ]) {
    await fixture.admin.query(`GRANT ${capability} WITH GRANT OPTION`);
    try {
      assert.equal(
        (await fixture.restart().fetch(delivery(id))).status,
        503,
        capability,
      );
      assert.deepEqual(fixture.wire.calls, []);
    } finally {
      await fixture.admin.query(
        `REVOKE GRANT OPTION FOR ${capability.replace(" TO ", " FROM ")}`,
      );
    }
  }
  assert.deepEqual(fixture.wire.calls, []);

  const creation = await fixture.restart().fetch(delivery(id));
  assert.deepEqual(fixture.wire.failures, []);
  assert.deepEqual(await creation.json(), { phase: "created" });
  assert.deepEqual(await (await fixture.restart().fetch(delivery(id))).json(), {
    phase: "idle",
  });
  assert.deepEqual(await (await fixture.restart().fetch(delivery())).json(), {
    phase: "verified",
  });
  const history = await (
    await api.fetch(request(`/api/history/${operation}`, managedFixtureRead))
  ).json();
  assert.deepEqual(history.budgets.normal, { used: 2, limit: 160 });
  assert.deepEqual(history.budgets.cleanup, { used: 0, limit: 40 });
  assert.equal(history.verdict, "partial");
  const inventory = await (
    await api.fetch(request("/api/inventory", managedFixtureRead))
  ).json();
  assert.equal(inventory.items[0].presence, "verified-present");
  const instance = inventory.items[0].instance;
  await startRefresh(fixture);
  const previousRefreshCalls = fixture.wire.refreshCalls.length;
  const verification = await api.fetch(
    request(bucketVerificationPath, managedFixtureAction, { instance }),
  );
  assert.equal(verification.status, 200);
  assert.equal((await verification.json()).kind, "verified-present");
  const teardownReview = await api.fetch(
    request(bucketTeardownReviewPath, managedFixtureAction, { instance }),
  );
  assert.equal(teardownReview.status, 200);
  const teardownPlan = await teardownReview.json();
  const approval = await api.fetch(
    request(bucketTeardownApprovalPath, managedFixtureAction, {
      plan: teardownPlan.id,
    }),
  );
  assert.equal(approval.status, 200);
  const teardown = (await approval.json()).operation;
  const deleteDelivery = randomUUID();
  await fixture.admin.query(
    "REVOKE UPDATE (removed_at) ON berth_bucket.operation FROM berth_bucket_settlement",
  );
  assert.equal(
    (await fixture.restart().fetch(delivery(deleteDelivery))).status,
    503,
  );
  assert.deepEqual(fixture.wire.calls, ["create", "get", "get"]);
  await fixture.admin.query(
    "GRANT UPDATE (removed_at) ON berth_bucket.operation TO berth_bucket_settlement",
  );
  assert.deepEqual(
    await (await fixture.restart().fetch(delivery(deleteDelivery))).json(),
    { phase: "removed" },
  );
  assert.deepEqual(
    await (await fixture.restart().fetch(delivery(deleteDelivery))).json(),
    { phase: "idle" },
  );
  assert.equal(fixture.wire.refreshCalls.length, previousRefreshCalls);
  const removed = await (
    await api.fetch(request(`/api/history/${teardown}`, managedFixtureRead))
  ).json();
  assert.equal(removed.teardown?.state, "removed");
  assert.deepEqual(
    (
      await (
        await api.fetch(
          request(`/api/inventory?instance=${instance}`, managedFixtureRead),
        )
      ).json()
    ).items,
    [],
  );
  assert.deepEqual(fixture.wire.failures, []);
  assert.deepEqual(fixture.wire.calls, [
    "create",
    "get",
    "get",
    "get",
    "objects",
    "versions",
    "uploads",
    "get",
    "delete",
    "absence",
  ]);
});

test("signed response loss preserves hosted accounting and admits independent removal evidence", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  await completeRefresh(fixture);
  const api = fixture.restart();
  const history = async (operation: string) => {
    const response = await api.fetch(
      request(`/api/history/${operation}`, managedFixtureRead),
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  const inventory = async () =>
    (await api.fetch(request("/api/inventory", managedFixtureRead))).json();
  const provision = async (name: string) => {
    const review = await api.fetch(request(`${bucketReviewPath}?name=${name}`));
    const result = await api.fetch(
      request(bucketApprovalPath, managedFixtureAction, {
        plan: (await review.json()).approval.id,
      }),
    );
    assert.equal(result.status, 200);
    return (await result.json()).operation as string;
  };
  const cancelled = await provision("Fixture.Cancelled");
  const cancellation = await api.fetch(
    request(bucketCancellationPath, managedFixtureAction, {
      operation: cancelled,
    }),
  );
  assert.equal(cancellation.status, 200);
  assert.equal((await history(cancelled)).provisioning.state, "cancelled");
  assert.deepEqual(await (await fixture.restart().fetch(delivery())).json(), {
    phase: "idle",
  });
  assert.deepEqual(fixture.wire.calls, []);

  const name = "Fixture.OwnerRemoval";
  const operation = await provision(name);
  fixture.wire.behavior.loseCreate = true;
  const create = delivery();
  assert.deepEqual(
    await (await fixture.restart().fetch(create.clone())).json(),
    { phase: "needs-reconciliation" },
  );
  assert.deepEqual(await (await fixture.restart().fetch(create)).json(), {
    phase: "idle",
  });
  assert.deepEqual((await history(operation)).unresolved, {
    requests: 1,
    mutations: 1,
  });
  const retry = (path: string, token: string) =>
    api.fetch(
      new Request(`${managedFixtureOrigin}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
  assert.equal(
    (await retry(`/api/retry/operations/${operation}`, managedFixtureAction))
      .status,
    401,
  );
  const signedIn = await retry("/api/retry/session", fixtureRetryOwner);
  assert.equal(signedIn.status, 200);
  const { session } = await signedIn.json();
  const reconciled = await retry(`/api/retry/operations/${operation}`, session);
  assert.equal(reconciled.status, 200);
  assert.equal((await reconciled.json()).result, "owned-instance");
  const current = (await inventory()).items[0];
  assert.equal(current.presence, "verified-present");

  const review = await api.fetch(
    request(bucketTeardownReviewPath, managedFixtureAction, {
      instance: current.instance,
    }),
  );
  assert.equal(review.status, 200);
  const plan = await review.json();
  assert.equal(plan.requestLimit, 7);
  const accepted = await api.fetch(
    request(bucketTeardownApprovalPath, managedFixtureAction, {
      plan: plan.id,
    }),
  );
  assert.equal(accepted.status, 200);
  const teardown = (await accepted.json()).operation;
  fixture.wire.behavior.loseDelete = true;
  const deletion = await fixture.restart().fetch(delivery());
  assert.deepEqual(fixture.wire.failures, []);
  assert.deepEqual(await deletion.json(), { phase: "removal-unconfirmed" });
  const uncertainInventory = (await inventory()).items;
  assert.equal(uncertainInventory[0].presence, "uncertain");
  const unresolved = await history(teardown);
  assert.equal(unresolved.outcome, "needs-reconciliation");
  assert.deepEqual(unresolved.budgets.cleanup, { used: 6, limit: 7 });
  assert.deepEqual(unresolved.unresolved, { requests: 1, mutations: 1 });

  const role = fixture.testRole("removal");
  await role.connect();
  try {
    for (const sql of [
      "UPDATE berth_bucket.teardown SET state = 'removed'",
      "UPDATE berth_bucket.teardown SET lease = NULL",
      "UPDATE berth_bucket.teardown_request SET charged_at = clock_timestamp()",
      "INSERT INTO berth_bucket.teardown_request (step) VALUES (5)",
      "UPDATE berth_bucket.operation SET state = 'succeeded'",
    ])
      await assert.rejects(role.query(sql), { code: "42501" });
  } finally {
    await role.end();
  }
  await assert.rejects(
    async () => {
      const usage = fixture.testRole("allowance");
      await usage.connect();
      try {
        await usage.query(
          "INSERT INTO berth_bucket.delivery (id, tenancy) VALUES ('synthetic', 'synthetic')",
        );
      } finally {
        await usage.end();
      }
    },
    { code: "42501" },
  );

  await fixture.admin.query("SELECT berth_request_activity.hold($1)", [
    managedFixtureScope.tenancy,
  ]);
  const target = { ...managedFixtureScope, name, instance: current.instance };
  assert.deepEqual(fixture.wire.ownerCalls, []);
  const owner = fixture.independentOwnerProvider();
  const signal = AbortSignal.timeout(5000);
  const identity = await owner(
    "identity",
    target,
    fixture.wire.id,
    null,
    signal,
  );
  assert.equal(identity.kind, "identified");
  assert.equal(identity.bucket.id, fixture.wire.id);
  for (const step of ["objects", "versions", "uploads"] as const) {
    assert.deepEqual(
      await owner(step, target, identity.bucket.id, identity.revision, signal),
      { kind: "empty" },
    );
  }
  assert.deepEqual(
    await owner(
      "revision",
      target,
      identity.bucket.id,
      identity.revision,
      signal,
    ),
    identity,
  );
  // The synthetic provider's HTTP Date has whole-second precision and intake requires proof after approval.
  await delay(1000 - (Date.now() % 1000));
  const deleted = await owner(
    "delete",
    target,
    identity.bucket.id,
    identity.revision,
    signal,
  );
  assert.equal(deleted.kind, "deleted");
  const absent = await owner(
    "absence",
    target,
    identity.bucket.id,
    identity.revision,
    signal,
  );
  assert.equal(absent.kind, "absent");
  const observedAt = absent.receipt.observedAt;
  const evidence: OwnerTeardownEvidence = {
    target: absent.target,
    teardown,
    providerId: absent.providerId,
    observedAt,
    presence: "verified-absent",
    deletion: {
      kind: "conditional-delete",
      revision: absent.revision,
      status: 204,
      requestId: deleted.receipt.requestId,
      acknowledgedAt: deleted.receipt.observedAt,
    },
    absence: {
      kind: "complete-authenticated-listing",
      scope: absent.target,
      status: 200,
      requestId: absent.receipt.requestId,
    },
  };
  assert.match(evidence.deletion.requestId, /^owner\/DELETE\//);
  assert.match(evidence.absence.requestId, /^owner\/GET\//);
  assert.deepEqual((await inventory()).items, uncertainInventory);
  const submit = fixture.independentIntake();
  assert.equal(
    await submit({
      ...evidence,
      absence: {
        ...evidence.absence,
        scope: { ...target, namespace: "wrong" },
      },
    }),
    "rejected",
  );
  assert.equal(await submit(evidence), "recorded");
  assert.equal(await fixture.independentIntake()(evidence), "already-recorded");
  assert.deepEqual(await history(teardown), {
    ...unresolved,
    teardown: { ...unresolved.teardown, ownerRemovedAt: observedAt },
  });
  assert.deepEqual((await inventory()).items, []);
  assert.deepEqual(fixture.wire.failures, []);
  assert.deepEqual(fixture.wire.ownerCalls, [
    "get",
    "objects",
    "versions",
    "uploads",
    "get",
    "delete",
    "absence",
  ]);
  assert.deepEqual(fixture.wire.calls, [
    "create",
    "get",
    "get",
    "objects",
    "versions",
    "uploads",
    "get",
    "delete",
  ]);
});

test("Setup target activation waits for queued work and unresolved writes on the managed ledger", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const host = fixture.restart();
  const endpoint = `${managedFixtureOrigin}/api/setup-target`;
  const headers = { authorization: `Bearer ${managedFixtureSetupTarget}` };
  const candidate = randomUUID();
  let authority = "";
  const { tenancy, namespace, region, compartment } = managedFixtureScope;

  /** Send a proposed immutable Setup revision without exposing provider credentials. */
  async function activate(
    previous: string | null,
    revision = candidate,
    coordinator = authority,
    status = 200,
  ) {
    const response = await host.fetch(
      new Request(endpoint, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "neon",
          previous,
          revision,
          authority: coordinator,
        }),
      }),
    );
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  }

  /** Read the revision through a freshly composed server after any lost response. */
  async function savedRevision() {
    const response = await fixture
      .restart()
      .fetch(new Request(`${endpoint}?provider=neon`, { headers }));
    assert.equal(response.status, 200);
    const state = await response.json();
    assert.match(state.authority, /^[a-f0-9]{64}$/);
    if (authority) assert.equal(state.authority, authority);
    authority = state.authority;
    return { revision: state.revision };
  }

  const unauthorized = await host.fetch(
    new Request(`${endpoint}?provider=neon`, {
      headers: { authorization: `Bearer ${managedFixtureAction}` },
    }),
  );
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(await savedRevision(), { revision: null });
  const differentAuthority =
    authority === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);
  assert.deepEqual(await activate(null, candidate, differentAuthority), {
    kind: "setup-changed",
  });

  const archive = "fixture-retained-archive";
  await fixture.registerActivity(archive);
  assert.deepEqual(await activate(null, candidate, authority, 503), {
    error: "unavailable",
  });
  const dispatch = {
    id: "fixture-possible-write",
    dispatchedAt: new Date().toISOString(),
    chargedAt: null,
  };
  assert.equal(
    await fixture.publishActivity(archive, 1, { dispatches: [dispatch] }),
    "published",
  );
  assert.equal(
    await fixture.publishActivity("fixture-journal", 2),
    "published",
  );
  await fixture.attestActivity();
  assert.deepEqual(await activate(null), { kind: "unresolved-write" });
  const observation = new Date().toISOString();
  const settledDispatches = [{ ...dispatch, notDispatched: true }];
  await fixture.admin.query(
    "SELECT berth_request_activity.authorize_correction($1, $2, 2, $3, $4, '[]')",
    [tenancy, archive, observation, JSON.stringify(settledDispatches)],
  );
  assert.equal(
    await fixture.publishActivity(archive, 2, {
      observedAt: observation,
      dispatches: settledDispatches,
    }),
    "published",
  );
  assert.deepEqual(await savedRevision(), { revision: null });

  const plan = randomUUID();
  await fixture.admin.query(
    `INSERT INTO berth_bucket.plan
    (id, tenancy, namespace, region, compartment, name, reviewed_at, expires_at,
      execution_expires_at, evidence, reviewed_activity)
    VALUES ($1, $2, $3, $4, $5, 'Fixture.Setup', now() - interval '3 minutes', now() + interval '1 minute',
      now() + interval '2 minutes', '{}', '{}')`,
    [plan, tenancy, namespace, region, compartment],
  );
  const writer = fixture.testRole("write");
  await writer.connect();
  let operation: string;
  try {
    await writer.query("BEGIN");
    const queued = await writer.query<{ id: string }>(
      `INSERT INTO berth_bucket.operation (plan, tenancy, name)
       VALUES ($1, $2, 'Fixture.Setup') RETURNING id`,
      [plan, tenancy],
    );
    const id = queued.rows[0]?.id;
    assert.ok(id);
    operation = id;
    const activation = activate(null);
    let waiting = false;
    for (let attempt = 0; attempt < 75 && !waiting; attempt++) {
      const lock = await fixture.admin.query(
        `SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      waiting = lock.rowCount !== 0;
      if (!waiting) {
        await delay(10);
      }
    }
    await writer.query("COMMIT");
    assert.deepEqual(await activation, { kind: "active-operation" });
    assert.equal(
      waiting,
      true,
      "activation must wait for the pending approval to commit",
    );
  } finally {
    await writer.end();
  }
  assert.deepEqual(await savedRevision(), { revision: null });

  await fixture.admin.query(
    `UPDATE berth_bucket.operation SET state = 'uncertain',
       approved_at = now() - interval '2 minutes' WHERE id = $1`,
    [operation],
  );
  await fixture.admin.query(
    `INSERT INTO berth_bucket.request (operation, lease, action, dispatched_at)
     VALUES ($1, $2, 'create', now() - interval '90 seconds')`,
    [operation, randomUUID()],
  );
  assert.deepEqual(await activate(null), { kind: "unresolved-write" });
  assert.deepEqual(await savedRevision(), { revision: null });

  await fixture.admin.query(
    `UPDATE berth_bucket.plan SET expires_at = now() - interval '75 seconds',
       execution_expires_at = now() - interval '1 minute' WHERE id = $1`,
    [plan],
  );
  assert.ok(await fixture.retainTerminalCreateProof(operation));
  const reconciled = await fixture.admin.query(
    `SELECT q.resolved_at, o.retry_closed_at FROM berth_bucket.request q
     JOIN berth_bucket.operation o ON o.id = q.operation WHERE operation = $1`,
    [operation],
  );
  assert.ok(reconciled.rows[0]?.resolved_at);
  assert.equal(reconciled.rows[0]?.retry_closed_at, null);
  assert.deepEqual(await activate(null), { kind: "activated" });
  assert.deepEqual(await savedRevision(), { revision: candidate });
  assert.deepEqual(await activate(null), { kind: "activated" });
  assert.deepEqual(await activate(null, randomUUID()), {
    kind: "setup-changed",
  });
  assert.equal(
    (
      await fixture.admin.query(
        `SELECT state FROM berth_bucket.operation WHERE id = $1`,
        [operation],
      )
    ).rows[0]?.state,
    "uncertain",
  );
  const stalePlan = randomUUID();
  await fixture.admin.query(
    `INSERT INTO berth_bucket.plan (id, tenancy, namespace, region, compartment, name,
         reviewed_at, expires_at, execution_expires_at, evidence, reviewed_activity)
     SELECT $1, tenancy, namespace, region, compartment, 'Fixture.StaleBinding',
         now(), now() + interval '1 minute', now() + interval '2 minutes', evidence, reviewed_activity
     FROM berth_bucket.plan WHERE id = $2`,
    [stalePlan, plan],
  );
  const staleApproval = await fixture.admin.query(
    `INSERT INTO berth_bucket.operation (plan, tenancy, name)
     VALUES ($1, $2, 'Fixture.StaleBinding') RETURNING id`,
    [stalePlan, tenancy],
  );
  assert.equal(staleApproval.rowCount, 0);
  assert.deepEqual(fixture.wire.calls, []);
});

test("managed creation binds approvals to the Setup-confirmed runtime and current revisions", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  await completeRefresh(fixture);
  const api = fixture.restart({ BERTH_SETUP_OPERATION_READINESS: "required" });
  const site = managedFixtureOrigin;
  const privateHeaders = {
    authorization: `Bearer ${managedFixtureSetupTarget}`,
    "content-type": "application/json",
  };
  const current = await api.fetch(
    new Request(`${site}/api/setup-target?provider=neon`, {
      headers: privateHeaders,
    }),
  );
  assert.equal(current.status, 200);
  const { authority } = await current.json();
  const evidence = {
    authority,
    neonRevision: null as string | null,
    ociRevision: null,
    writerHost: "ep-fixture.eu-fixture.aws.neon.tech",
    oci: managedFixtureScope,
  };

  /** Confirm the authenticated owner's staged provider evidence through the actual role. */
  async function check(
    candidate: typeof evidence,
    headers: HeadersInit = privateHeaders,
  ) {
    return api.fetch(
      new Request(`${site}/api/setup-target/readiness`, {
        method: "POST",
        headers,
        body: JSON.stringify(candidate),
      }),
    );
  }

  /** Open the existing review for a name on this managed host. */
  async function review() {
    const response = await api.fetch(
      request(`${bucketReviewPath}?name=Fixture.SetupReadiness`),
    );
    assert.equal(response.status, 200);
    return response.json();
  }

  assert.equal(
    (await api.fetch(request("/api/history", managedFixtureRead))).status,
    200,
  );
  assert.equal(
    (
      await check(evidence, {
        ...privateHeaders,
        authorization: `Bearer ${managedFixtureAction}`,
      })
    ).status,
    401,
  );
  assert.ok((await review()).blockers.includes("setup-target-unready"));
  assert.deepEqual(
    await (
      await check({
        ...evidence,
        writerHost: "ep-other.eu-fixture.aws.neon.tech",
      })
    ).json(),
    { status: "target-mismatch" },
  );
  assert.deepEqual(await (await check(evidence)).json(), {
    status: "confirmed",
  });
  const original = (await review()).approval.id;

  const revision = randomUUID();
  const activated = await api.fetch(
    new Request(`${site}/api/setup-target`, {
      method: "PUT",
      headers: privateHeaders,
      body: JSON.stringify({
        authority,
        provider: "neon",
        previous: null,
        revision,
      }),
    }),
  );
  assert.deepEqual(await activated.json(), { kind: "activated" });
  assert.ok((await review()).blockers.includes("setup-target-unready"));
  assert.deepEqual(await (await check(evidence)).json(), {
    status: "setup-changed",
  });
  assert.deepEqual(
    await (await check({ ...evidence, neonRevision: revision })).json(),
    { status: "confirmed" },
  );
  assert.equal(
    (
      await api.fetch(
        request(bucketApprovalPath, managedFixtureAction, { plan: original }),
      )
    ).status,
    409,
  );
  const active = (await review()).approval.id;
  assert.equal(
    (
      await api.fetch(
        request(bucketApprovalPath, managedFixtureAction, { plan: active }),
      )
    ).status,
    200,
  );
});

/** Establish the one privately pinned OCI ledger using the owner role. */
async function bindOciSetup(fixture: ManagedFixture) {
  const owner = fixture.admin;
  await owner.query("SET ROLE neondb_owner");
  const { tenancy, region, namespace, compartment } = managedFixtureScope;
  const { rows } = await owner.query<{ authority: string }>(
    "SELECT berth_setup_control.authority($1) AS authority",
    [tenancy],
  );
  const authority = rows[0]?.authority;
  assert.ok(authority);
  await owner.query(
    `SELECT berth_setup_control.bind_oci_verification($1, $2, $3, $4, clock_timestamp())`,
    [tenancy, authority, region, namespace],
  );
  const checks = {
    hostedTriggersStopped: true,
    queuedDeliveriesDrained: true,
    executorRoutesStopped: true,
    retryChecksStopped: true,
    continuationsStopped: true,
    ownerRunsStopped: true,
    inventoryComplete: true,
    reservesVerified: true,
    managedDispatchDrained: true,
  };

  /** Submit one owner intent with the exact cutoff and observation from the scenario. */
  async function authorize(
    window: string,
    attempt: string,
    {
      intent = "saved-target",
      candidate = randomUUID(),
      credential = randomUUID(),
      minutes = 10,
      checkedAt = null,
      expectedRevision = null,
    }: {
      intent?: string;
      candidate?: string;
      credential?: string;
      minutes?: number;
      checkedAt?: string | null;
      expectedRevision?: string | null;
    } = {},
  ) {
    const { rows } = await owner.query<{ status: string }>(
      `SELECT berth_setup_control.authorize_oci_verification(
        $1, $2, $3, $4, $5, $6, $7, $8, $9,
        clock_timestamp() + make_interval(mins => $10), COALESCE($11::timestamptz, clock_timestamp()), $12
      ) AS status`,
      [
        tenancy,
        authority,
        window,
        attempt,
        intent,
        candidate,
        credential,
        compartment,
        expectedRevision,
        minutes,
        checkedAt,
        checks,
      ],
    );
    return rows[0]?.status;
  }

  /** Preserve PostgreSQL precision when testing an older owner observation. */
  async function checkTime() {
    const { rows } = await owner.query<{ time: string }>(
      "SELECT clock_timestamp()::text AS time",
    );
    assert.ok(rows[0]?.time);
    return rows[0].time;
  }

  return {
    owner,
    tenancy,
    authority,
    compartment,
    checks,
    authorize,
    checkTime,
  };
}

test("owner reopening and OCI Setup window authorization serialize on the same hold", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const { owner, tenancy, checks, authorize } = await bindOciSetup(fixture);
  const contender = fixture.testOwner();
  await contender.connect();
  try {
    await contender.query("SET ROLE neondb_owner");
    const competing = await contender.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    const competingPid = competing.rows[0]?.pid;
    assert.ok(competingPid);
    await owner.query("SELECT berth_request_activity.hold($1)", [tenancy]);
    assert.equal(
      await fixture.publishActivity("fixture-journal", 2),
      "published",
    );
    await owner.query("BEGIN");
    assert.equal(
      await authorize(randomUUID(), randomUUID(), { intent: "reconnect" }),
      "authorized",
    );
    const reopening = contender.query(
      "SELECT berth_request_activity.attest($1, clock_timestamp(), $2::jsonb - 'managedDispatchDrained')",
      [tenancy, checks],
    );
    void reopening.catch(() => undefined);
    let waiting = false;
    for (let probe = 0; probe < 30 && !waiting; probe += 1) {
      const locks = await owner.query<{ waiting: boolean }>(
        "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting",
        [competingPid],
      );
      waiting = locks.rows[0]?.waiting === true;
      if (!waiting) await delay(10);
    }
    await owner.query("COMMIT");
    await assert.rejects(
      reopening,
      /OCI Setup verification must be sealed and drained/,
    );
    assert.equal(waiting, true);
    await assert.rejects(
      owner.query(
        "SELECT berth_request_activity.attest_after_setup_drain($1, clock_timestamp(), $2::jsonb - 'managedDispatchDrained')",
        [tenancy, checks],
      ),
      { code: "42883" },
    );
  } finally {
    await owner.query("ROLLBACK");
    await contender.end();
  }
});

test("owner authorizes one held OCI Setup intent and a lost permit response cannot send twice", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const { owner, tenancy, authority, compartment, checks, authorize } =
    await bindOciSetup(fixture);
  await owner.query("SELECT berth_request_activity.hold($1)", [tenancy]);
  assert.equal(
    await fixture.publishActivity("fixture-journal", 2),
    "published",
  );
  const window = randomUUID();
  const attempt = randomUUID();
  const candidate = randomUUID();
  const credential = randomUUID();
  assert.equal(
    await authorize(window, attempt, { candidate, credential }),
    "authorized",
  );
  const bridge = fixture.testSetupVerification();
  await bridge.connect();
  try {
    const permit = () =>
      bridge.query<{
        status: { kind: string; receipt: string; operation: string };
      }>(
        `SELECT berth_setup_control.claim_oci_verification_read(
          $1, $2, $3, $4, 'verify-namespace', NULL
        ) AS status`,
        [tenancy, authority, window, attempt],
      );
    const first = (await permit()).rows[0]?.status;
    const replay = (await permit()).rows[0]?.status;
    assert.equal(first?.kind, "dispatch");
    assert.equal(first.operation, "get-namespace");
    assert.equal(replay?.kind, "replayed");
    assert.equal(replay.receipt, first.receipt);
    await assert.rejects(
      fixture.attestActivity(),
      /OCI Setup verification must be sealed and drained/,
    );

    const receipt = createHash("sha256")
      .update("fixture-namespace")
      .digest("hex");
    const namespaceResult = await bridge.query<{ status: string }>(
      `SELECT berth_setup_control.record_oci_verification_read(
        $1, $2, $3, $4, $5, 'ok', clock_timestamp(), $6
      ) AS status`,
      [tenancy, authority, window, attempt, first.receipt, receipt],
    );
    assert.equal(namespaceResult.rows[0]?.status, "recorded");
    const buckets = await bridge.query<{
      status: { kind: string; receipt: string };
    }>(
      `SELECT berth_setup_control.claim_oci_verification_read(
        $1, $2, $3, $4, 'verify-buckets', $5
      ) AS status`,
      [tenancy, authority, window, attempt, compartment],
    );
    const listed = buckets.rows[0]?.status;
    assert.equal(listed?.kind, "dispatch");
    const bucketReceipt = createHash("sha256")
      .update("fixture-buckets")
      .digest("hex");
    await bridge.query(
      `SELECT berth_setup_control.record_oci_verification_read(
        $1, $2, $3, $4, $5, 'ok', clock_timestamp(), $6
      )`,
      [tenancy, authority, window, attempt, listed.receipt, bucketReceipt],
    );
    const completion = await owner.query<{ time: string }>(
      `SELECT berth_request_activity.iso(settled_at) AS time
        FROM berth_setup_control.oci_read WHERE id = $1`,
      [listed.receipt],
    );
    await owner.query(
      "UPDATE berth_setup_control.oci_window SET deadline = clock_timestamp() WHERE id = $1",
      [window],
    );
    const finish = () =>
      bridge.query<{ status: string }>(
        "SELECT berth_setup_control.finish_oci_verification($1, $2, $3, $4) AS status",
        [tenancy, authority, window, attempt],
      );
    assert.equal((await finish()).rows[0]?.status, "verified");
    assert.equal((await finish()).rows[0]?.status, "verified");
    const read = async () => {
      const result = await bridge.query<{ proof: Record<string, unknown> }>(
        "SELECT berth_setup_control.oci_verification_proof($1, $2, $3, $4) AS proof",
        [tenancy, authority, window, attempt],
      );
      return result.rows[0]?.proof;
    };
    const sealed = await read();
    assert.equal(sealed?.reattested, false);
    assert.equal(sealed?.verifiedAt, completion.rows[0]?.time);
    assert.deepEqual(
      [
        sealed?.candidate,
        sealed?.credentialVersion,
        sealed?.expectedRevision,
        sealed?.compartment,
      ],
      [candidate, credential, null, compartment],
    );
    assert.equal(
      Date.parse(String(sealed?.expiresAt)) -
        Date.parse(String(sealed?.verifiedAt)),
      900_000,
    );
    await owner.query(
      "SELECT berth_setup_control.drain_oci_verification($1, $2, $3, clock_timestamp(), $4)",
      [tenancy, authority, window, checks],
    );
    const projected = await owner.query<{
      activity: {
        dispatches: { id: string; dispatchedAt: string; chargedAt: string }[];
      };
    }>(
      `SELECT berth_request_activity.facts($1, date_trunc('milliseconds', clock_timestamp())) AS activity`,
      [tenancy],
    );
    const recorded = projected.rows[0]?.activity.dispatches;
    assert.ok(recorded);
    assert.deepEqual(
      new Set(recorded.map(({ id }) => id)),
      new Set([`setup-read-${first.receipt}`, `setup-read-${listed.receipt}`]),
    );
    assert.ok(recorded.every(({ chargedAt }) => Date.parse(chargedAt) > 0));
    assert.equal(
      await fixture.publishActivity("fixture-journal", 3, {
        dispatches: recorded,
      }),
      "published",
    );

    await fixture.attestActivity();
    assert.equal((await read())?.reattested, true);
    const managedReader = fixture.testRole("read");
    await managedReader.connect();
    try {
      const current = await managedReader.query<{
        activity: { dispatches: { id: string }[] };
      }>(
        `SELECT berth_request_activity.projection($1, statement_timestamp()) AS activity`,
        [tenancy],
      );
      assert.equal(current.rows[0]?.activity.dispatches.length, 2);
    } finally {
      await managedReader.end();
    }

    // Age the stored successful verification while keeping the original dispatch window and hold.
    await owner.query(
      `WITH aged AS (SELECT clock_timestamp() - interval '16 minutes' AS verified)
        UPDATE berth_setup_control.oci_window SET sealed_at = aged.verified, verified_at = aged.verified
        FROM aged WHERE id = $1`,
      [window],
    );
    assert.equal(await read(), null);
  } finally {
    await bridge.end();
  }
});

test("held OCI Setup requires fresh, complete source and meter evidence and protects cleanup", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const { owner, tenancy, authority, authorize, checkTime } =
    await bindOciSetup(fixture);
  const window = randomUUID();
  const attempt = randomUUID();
  const send = (intent = "saved-target", checkedAt: string | null = null) =>
    authorize(window, attempt, { intent, checkedAt, minutes: 30 });

  await owner.query("BEGIN");
  await owner.query("SELECT berth_request_activity.hold($1)", [tenancy]);
  assert.equal(await send(), "hold-required");
  await owner.query("COMMIT");
  assert.equal(await send(), "headroom-unavailable");
  const beforePublish = await checkTime();
  const reserves = [{ id: "fixture-cleanup", requests: 9, kind: "cleanup" }];
  assert.equal(
    await fixture.publishActivity("fixture-journal", 2, { reserves }),
    "published",
  );
  assert.equal(await send("saved-target", beforePublish), "drain-required");
  const allowance = await owner.query<{ monthly: unknown }>(
    "SELECT monthly FROM berth_oci_allowances.storage WHERE tenancy = $1",
    [tenancy],
  );
  const monthly = allowance.rows[0]?.monthly;
  await owner.query(
    `UPDATE berth_oci_allowances.storage SET monthly = jsonb_set(monthly, '{requests,reading,used}', '49988')
      WHERE tenancy = $1`,
    [tenancy],
  );
  assert.equal(await send("first-selection"), "headroom-unavailable");
  await owner.query(
    `UPDATE berth_oci_allowances.storage
      SET monthly = jsonb_set(monthly, '{requests,reading,expiresAt}', '"2000-01-01T00:00:00.000Z"')
      WHERE tenancy = $1`,
    [tenancy],
  );
  assert.equal(await send(), "headroom-unavailable");
  await owner.query(
    "UPDATE berth_oci_allowances.storage SET monthly = $2 WHERE tenancy = $1",
    [tenancy, monthly],
  );
  await owner.query(
    "UPDATE berth_request_activity.revision SET observed_at = clock_timestamp() - interval '16 minutes' WHERE tenancy = $1",
    [tenancy],
  );
  assert.equal(await send(), "headroom-unavailable");
  const observedAt = new Date().toISOString();
  assert.equal(
    await fixture.publishActivity("fixture-journal", 3, {
      reserves,
      observedAt,
    }),
    "published",
  );
  assert.equal(
    await fixture.publishActivity("fixture-journal", 3, {
      reserves: [],
      observedAt,
    }),
    "conflicting",
  );
  assert.equal(await send(), "headroom-unavailable");
  assert.equal(
    await fixture.publishActivity("fixture-journal", 4, { reserves }),
    "published",
  );
  assert.equal(await send(), "authorized");
  const bridge = fixture.testSetupVerification();
  await bridge.connect();
  try {
    const claim = async () => {
      const result = await bridge.query<{
        status: { kind: string; remainingMs?: number };
      }>(
        `SELECT berth_setup_control.claim_oci_verification_read($1, $2, $3, $4, 'verify-namespace', NULL) AS status`,
        [tenancy, authority, window, attempt],
      );
      return result.rows[0]?.status;
    };
    await owner.query(
      `UPDATE berth_oci_allowances.storage SET monthly = jsonb_set(monthly, '{requests,reading,used}', '49991')
        WHERE tenancy = $1`,
      [tenancy],
    );
    assert.deepEqual(await claim(), { kind: "unavailable" });
    await owner.query(
      "UPDATE berth_oci_allowances.storage SET monthly = $2 WHERE tenancy = $1",
      [tenancy, monthly],
    );
    await bridge.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    assert.deepEqual(await claim(), { kind: "unavailable" });
    await bridge.query("ROLLBACK");
    const authorized = await claim();
    assert.equal(authorized?.kind, "dispatch");
    assert.ok(authorized.remainingMs && authorized.remainingMs <= 10_000);
  } finally {
    await bridge.end();
  }
});

test("managed review and held OCI Setup agree on the exact request headroom after cleanup and external activity", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  await completeRefresh(fixture);
  const api = fixture.restart();
  const review = async (name: string) => {
    const response = await api.fetch(
      request(`${bucketReviewPath}?name=${name}`),
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  const provision = await review("Fixture.ParityBucket");
  const approved = await api.fetch(
    request(bucketApprovalPath, managedFixtureAction, {
      plan: provision.approval.id,
    }),
  );
  assert.equal(approved.status, 200);
  assert.deepEqual(await (await api.fetch(delivery())).json(), {
    phase: "created",
  });
  assert.deepEqual(await (await api.fetch(delivery())).json(), {
    phase: "verified",
  });
  const inventory = await (
    await api.fetch(request("/api/inventory", managedFixtureRead))
  ).json();
  const teardownReview = await api.fetch(
    request(bucketTeardownReviewPath, managedFixtureAction, {
      instance: inventory.items[0].instance,
    }),
  );
  assert.equal(teardownReview.status, 200);
  const teardown = await api.fetch(
    request(bucketTeardownApprovalPath, managedFixtureAction, {
      plan: (await teardownReview.json()).id,
    }),
  );
  assert.equal(teardown.status, 200);
  fixture.wire.behavior.versions = true;
  assert.deepEqual(await (await api.fetch(delivery())).json(), {
    phase: "versions-present",
  });

  const { owner, tenancy, authorize } = await bindOciSetup(fixture);
  const cutoff = await owner.query<{ time: string }>(
    "SELECT monthly#>>'{requests,reading,accountingCutoff}' AS time FROM berth_oci_allowances.storage WHERE tenancy = $1",
    [tenancy],
  );
  const chargedAt = cutoff.rows[0]?.time;
  assert.ok(chargedAt);
  const external = {
    dispatches: [
      {
        id: "fixture-at-cutoff",
        reserve: "fixture-external-cleanup",
        dispatchedAt: chargedAt,
        chargedAt,
      },
      {
        id: "fixture-possible-read",
        dispatchedAt: new Date().toISOString(),
        chargedAt: null,
      },
    ],
    reserves: [
      { id: "fixture-external-cleanup", requests: 9, kind: "cleanup" },
    ],
  };
  assert.equal(
    await fixture.publishActivity("fixture-journal", 2, external),
    "published",
  );

  const checkHeadroom = async (
    used: number,
    remaining: number,
    revision: number,
  ) => {
    await owner.query(
      `UPDATE berth_oci_allowances.storage SET monthly = jsonb_set(monthly, '{requests,reading,used}', to_jsonb($2::integer))
        WHERE tenancy = $1`,
      [tenancy, used],
    );
    const { requests } = await review("Fixture.ParityNext");
    assert.equal(requests.status, "current");
    assert.equal(requests.remaining, remaining);
    assert.equal(requests.reserved, 45);
    assert.equal(requests.unreported, 7);
    assert.equal(requests.uncertain, 1);
    await owner.query("SELECT berth_request_activity.hold($1)", [tenancy]);
    assert.equal(
      await fixture.publishActivity("fixture-journal", revision, external),
      "published",
    );
    return authorize(randomUUID(), randomUUID(), { intent: "first-selection" });
  };
  assert.equal(await checkHeadroom(49_944, 3, 3), "headroom-unavailable");
  await fixture.attestActivity();
  assert.equal(await checkHeadroom(49_943, 4, 4), "authorized");
});

test("an OCI Setup timeout fences replay and carries a known read across UTC rollover after drain", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const {
    owner,
    tenancy,
    authority,
    compartment,
    checks,
    authorize,
    checkTime,
  } = await bindOciSetup(fixture);
  await owner.query("SELECT berth_request_activity.hold($1)", [tenancy]);
  assert.equal(
    await fixture.publishActivity("fixture-journal", 2),
    "published",
  );
  const window = randomUUID();
  const attempt = randomUUID();
  const bridge = fixture.testSetupVerification();
  const competitor = fixture.testSetupVerification();
  await Promise.all([bridge.connect(), competitor.connect()]);
  try {
    await assert.rejects(
      bridge.query("SELECT * FROM berth_setup_control.oci_read"),
      { code: "42501" },
    );
    await assert.rejects(
      bridge.query(
        "SELECT berth_setup_control.bind_oci_verification($1, $2, 'eu-frankfurt-1', 'fixture', clock_timestamp())",
        [tenancy, authority],
      ),
      { code: "42501" },
    );
    const newWindow = (id: string, run: string) =>
      authorize(id, run, { intent: "reconnect" });
    assert.equal(await newWindow(window, attempt), "authorized");
    assert.equal(await newWindow(randomUUID(), randomUUID()), "window-in-use");
    const permits = await Promise.all(
      [bridge, competitor].map((client) =>
        client.query<{
          status: { kind: string; receipt: string; deadline: string };
        }>(
          `SELECT berth_setup_control.claim_oci_verification_read($1, $2, $3, $4, 'verify-namespace', NULL) AS status`,
          [tenancy, authority, window, attempt],
        ),
      ),
    );
    const outcomes = permits.map(({ rows }) => rows[0]?.status);
    assert.deepEqual(outcomes.map((item) => item?.kind).sort(), [
      "dispatch",
      "replayed",
    ]);
    const committed = outcomes.find((item) => item?.kind === "dispatch");
    assert.ok(committed);
    const drain = async (id = window, checkedAt?: string) => {
      const result = await owner.query<{ status: string }>(
        `SELECT berth_setup_control.drain_oci_verification(
          $1, $2, $3, COALESCE($5::timestamptz, clock_timestamp()), $4
        ) AS status`,
        [tenancy, authority, id, checks, checkedAt],
      );
      return result.rows[0]?.status;
    };
    assert.equal(await drain(), "drain-required");
    await assert.rejects(
      fixture.attestActivity(),
      /OCI Setup verification must be sealed and drained/,
    );

    // Expire the synthetic permit and window without a wall-clock delay.
    await owner.query(
      `UPDATE berth_setup_control.oci_window
        SET authorized_at = clock_timestamp() - interval '30 seconds',
          deadline = clock_timestamp() - interval '10 seconds' WHERE id = $1`,
      [window],
    );
    await owner.query(
      "UPDATE berth_setup_control.oci_read SET dispatched_at = clock_timestamp() - interval '20 seconds', deadline = clock_timestamp() - interval '10 seconds' WHERE id = $1",
      [committed.receipt],
    );
    const oldArgs = [tenancy, authority, window, attempt];
    const replay = await bridge.query<{ status: unknown }>(
      "SELECT berth_setup_control.claim_oci_verification_read($1, $2, $3, $4, 'verify-namespace', NULL) AS status",
      oldArgs,
    );
    assert.deepEqual(replay.rows[0]?.status, {
      kind: "replayed",
      receipt: committed.receipt,
      outcome: null,
    });
    const newStep = await bridge.query<{ status: unknown }>(
      "SELECT berth_setup_control.claim_oci_verification_read($1, $2, $3, $4, 'verify-buckets', $5) AS status",
      [...oldArgs, compartment],
    );
    assert.deepEqual(newStep.rows[0]?.status, { kind: "unavailable" });
    await bridge.query(
      "SELECT berth_setup_control.seal_oci_verification($1, $2, $3, $4)",
      [tenancy, authority, window, attempt],
    );
    const beforeClosure = await checkTime();
    await owner.query(
      "SELECT berth_request_activity.close_source($1, 'fixture-journal', 2)",
      [tenancy],
    );
    assert.equal(await drain(window, beforeClosure), "drain-required");
    assert.equal(await drain(), "drained");

    const nextMonthFacts = async () => {
      const projection = await owner.query<{
        activity: { dispatches: { id: string; chargedAt: string | null }[] };
      }>(
        `SELECT berth_request_activity.facts($1, date_trunc('month', clock_timestamp(), 'UTC') + interval '1 month') AS activity`,
        [tenancy],
      );
      return projection.rows[0]?.activity.dispatches;
    };
    assert.deepEqual(
      (await nextMonthFacts())?.map(({ id, chargedAt }) => [id, chargedAt]),
      [[`setup-read-${committed.receipt}`, null]],
    );
    await fixture.attestActivity();
    const available = await owner.query<{ reason: string | null }>(
      "SELECT berth_setup_control.blocker($1) AS reason",
      [tenancy],
    );
    assert.equal(available.rows[0]?.reason, null);
    await owner.query("SELECT berth_request_activity.hold($1)", [tenancy]);
    const nextWindow = randomUUID();
    const nextAttempt = randomUUID();
    assert.equal(await newWindow(nextWindow, nextAttempt), "authorized");

    await owner.query(
      `SELECT berth_setup_control.resolve_oci_verification_read($1, $2, $3, $4, NULL, true)`,
      [tenancy, authority, window, committed.receipt],
    );
    assert.deepEqual(await nextMonthFacts(), []);

    const nextArgs = [tenancy, authority, nextWindow, nextAttempt];
    const nextPermit = await bridge.query<{ status: { receipt: string } }>(
      `SELECT berth_setup_control.claim_oci_verification_read($1, $2, $3, $4, 'verify-namespace', NULL) AS status`,
      nextArgs,
    );
    const nextReceipt = nextPermit.rows[0]?.status.receipt;
    assert.ok(nextReceipt);
    const record = (
      outcome: string,
      charge: string | null,
      digest: string | null,
    ) =>
      bridge.query<{ status: string }>(
        `SELECT berth_setup_control.record_oci_verification_read($1, $2, $3, $4, $5, $6, $7, $8) AS status`,
        [...nextArgs, nextReceipt, outcome, charge, digest],
      );
    assert.equal(
      (await record("unknown", null, null)).rows[0]?.status,
      "recorded",
    );
    assert.equal(await drain(nextWindow), "drain-required");
    const lateCharge = new Date().toISOString();
    const beforeReceipt = await checkTime();
    const lateDigest = createHash("sha256")
      .update("fixture-late-result")
      .digest("hex");
    assert.equal(
      (await record("ok", lateCharge, lateDigest)).rows[0]?.status,
      "recorded",
    );
    assert.equal(
      (await record("ok", lateCharge, lateDigest)).rows[0]?.status,
      "recorded",
    );
    const finished = await bridge.query<{ status: string }>(
      "SELECT berth_setup_control.finish_oci_verification($1, $2, $3, $4) AS status",
      nextArgs,
    );
    assert.equal(finished.rows[0]?.status, "unavailable");
    assert.equal(await drain(nextWindow, beforeReceipt), "drain-required");
    assert.equal(await drain(nextWindow), "drained");
    await fixture.registerActivity("fixture-unknown-journal");
    assert.equal(
      await fixture.publishActivity("fixture-unknown-journal", 1, {
        dispatches: [
          {
            id: "fixture-possible-write",
            dispatchedAt: new Date().toISOString(),
            chargedAt: null,
          },
        ],
      }),
      "published",
    );
    await fixture.attestActivity();
    const blocked = await owner.query<{ reason: string }>(
      "SELECT berth_setup_control.blocker($1) AS reason",
      [tenancy],
    );
    assert.equal(blocked.rows[0]?.reason, "unresolved-write");
  } finally {
    await Promise.all([bridge.end(), competitor.end()]);
  }
});

test("the restricted Setup bridge reports the pinned authority before the first OCI revision", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const host = fixture.restart();
  const path = setupOciVerificationPath;
  const status = () =>
    host.fetch(request(path, managedFixtureSetupTarget, { action: "status" }));
  const denied = await host.fetch(
    request(path, managedFixtureAction, { action: "status" }),
  );
  assert.equal(denied.status, 401);
  assert.equal((await status()).status, 503);

  const { tenancy, authority } = await bindOciSetup(fixture);
  const response = await status();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    result: {
      authority,
      tenancy,
      region: managedFixtureScope.region,
      namespace: managedFixtureScope.namespace,
      revision: null,
      saved: null,
      window: null,
    },
  });
});

test("held OCI publication serializes exact proof, blockers, expiry and same-target custody against PostgreSQL", async (t) => {
  const fixture = await managedHostingFixture();
  t.after(() => fixture.close());
  const host = fixture.restart();
  const { owner, tenancy, authority, compartment, checks, authorize } =
    await bindOciSetup(fixture);
  const scope = {
    region: managedFixtureScope.region,
    namespace: managedFixtureScope.namespace,
    compartment,
  };
  const retained = "fixture-setup-activation-blocker";
  let journalRevision = 1;
  let retainedRevision = 0;
  let reconciled: {
    id: string;
    dispatchedAt: string;
    chargedAt: null;
    notDispatched: boolean;
  }[] = [];

  /** Exercise the managed HTTP bridge and its restricted PostgreSQL login. */
  async function send(command: object) {
    const response = await host.fetch(
      request(setupOciVerificationPath, managedFixtureSetupTarget, command),
    );
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }

  /** Authorize and settle the two native reads for one immutable staged candidate. */
  async function verify(
    intent: string,
    expectedRevision: string | null,
    previousCandidate: string | null,
  ) {
    await owner.query("SELECT berth_request_activity.hold($1)", [tenancy]);
    assert.equal(
      await fixture.publishActivity("fixture-journal", ++journalRevision),
      "published",
    );
    assert.equal(
      await fixture.publishActivity(retained, ++retainedRevision, {
        dispatches: reconciled,
      }),
      "published",
    );
    const identity = { authority, window: randomUUID(), attempt: randomUUID() };
    const candidate = randomUUID();
    const credential = randomUUID();
    assert.equal(
      await authorize(identity.window, identity.attempt, {
        intent,
        candidate,
        credential,
        expectedRevision,
      }),
      "authorized",
    );
    for (const [step, target] of [
      ["verify-namespace", null],
      ["verify-buckets", compartment],
    ] as const) {
      const claim = await send({
        ...identity,
        action: "claim",
        step,
        compartment: target,
      });
      assert.equal(claim.kind, "dispatch");
      assert.ok(claim.remainingMs > 0 && claim.remainingMs <= 10_000);
      const replay = await send({
        ...identity,
        action: "claim",
        step,
        compartment: target,
      });
      assert.deepEqual(replay, {
        kind: "replayed",
        receipt: claim.receipt,
        outcome: null,
      });
      const receiptDigest = createHash("sha256")
        .update(claim.receipt)
        .digest("hex");
      assert.deepEqual(
        await send({
          ...identity,
          action: "record",
          receipt: claim.receipt,
          outcome: "ok",
          chargedAt: new Date().toISOString(),
          receiptDigest,
        }),
        { kind: "recorded" },
      );
    }
    const status = await send({ action: "status", candidate });
    assert.equal(status.window.state, "verified");
    assert.ok(Date.parse(status.window.verifiedAt) > 0);
    return {
      ...identity,
      ...scope,
      action: "activate",
      candidate,
      credentialVersion: credential,
      expectedRevision,
      previousCandidate,
      previousCompartment: expectedRevision ? compartment : null,
    };
  }

  /** Drain a sealed successful window before the owner explicitly reopens admission. */
  async function reopen(window: string) {
    await owner.query(
      "SELECT berth_setup_control.drain_oci_verification($1, $2, $3, clock_timestamp(), $4)",
      [tenancy, authority, window, checks],
    );
    await fixture.attestActivity();
  }

  const generic = await host.fetch(
    new Request(`${managedFixtureOrigin}/api/setup-target`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${managedFixtureSetupTarget}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        authority,
        previous: null,
        provider: "oci",
        revision: randomUUID(),
      }),
    }),
  );
  assert.deepEqual(await generic.json(), { kind: "setup-changed" });

  await fixture.registerActivity(retained);
  const first = await verify("first-selection", null, null);
  assert.deepEqual(await send(first), { kind: "drain-required" });
  assert.deepEqual(await send({ ...first, credentialVersion: randomUUID() }), {
    kind: "setup-changed",
  });
  const dispatch = {
    id: "possible-write",
    dispatchedAt: new Date().toISOString(),
    chargedAt: null,
  };
  assert.equal(
    await fixture.publishActivity(retained, ++retainedRevision, {
      dispatches: [dispatch],
    }),
    "published",
  );
  await reopen(first.window);
  assert.deepEqual(await send(first), { kind: "unresolved-write" });
  assert.equal(
    (await send({ action: "status", candidate: first.candidate })).saved,
    null,
  );
  const correction = new Date().toISOString();
  reconciled = [{ ...dispatch, notDispatched: true }];
  await owner.query(
    "SELECT berth_request_activity.authorize_correction($1, $2, $3, $4, $5, '[]')",
    [
      tenancy,
      retained,
      ++retainedRevision,
      correction,
      JSON.stringify(reconciled),
    ],
  );
  assert.equal(
    await fixture.publishActivity(retained, retainedRevision, {
      observedAt: correction,
      dispatches: reconciled,
    }),
    "published",
  );
  await fixture.attestActivity();
  assert.deepEqual(await Promise.all([send(first), send(first)]), [
    { kind: "activated" },
    { kind: "activated" },
  ]);
  assert.equal((await send({ action: "status" })).revision, first.window);

  const rotation = await verify("rotate-key", first.window, first.candidate);
  await reopen(rotation.window);
  assert.deepEqual(
    await send({ ...rotation, previousCandidate: randomUUID() }),
    { kind: "setup-changed" },
  );
  assert.deepEqual(await send(rotation), { kind: "activated" });
  const rotated = await send({
    action: "status",
    candidate: rotation.candidate,
  });
  assert.equal(rotated.revision, first.window);
  assert.equal(rotated.saved.credentialVersion, rotation.credentialVersion);
  assert.deepEqual(await send(first), { kind: "activated" });
  assert.equal(
    (await send({ action: "status" })).saved.candidate,
    rotation.candidate,
  );

  const expired = await verify("rotate-key", first.window, rotation.candidate);
  await reopen(expired.window);
  await owner.query(
    `WITH aged AS (SELECT clock_timestamp() - interval '16 minutes' AS verified)
     UPDATE berth_setup_control.oci_window SET verified_at = aged.verified, sealed_at = aged.verified
     FROM aged WHERE id = $1`,
    [expired.window],
  );
  assert.equal(
    (await send({ action: "status", candidate: expired.candidate })).window
      .state,
    "expired",
  );
  assert.deepEqual(await send(expired), { kind: "proof-unavailable" });
  assert.equal(
    (await send({ action: "status" })).saved.candidate,
    rotation.candidate,
  );
});
