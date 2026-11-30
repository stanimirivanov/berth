import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { isOperationId } from "../../contracts/history-fields.ts";
import type { D1DatabaseIdentity } from "../../src/application/d1/contract.ts";
import {
  type D1FixtureEmptiness,
  type D1History,
  type D1OwnerRemovalEvidence,
  type D1ProvisioningApproval,
  type D1TeardownApproval,
  d1Lifecycle,
} from "../../src/application/d1/lifecycle.ts";
import { boundedJson } from "../../src/http/bounded-json.ts";
import { d1Management } from "../../src/providers/cloudflare/d1-management.ts";
import {
  postgresD1Ledger,
  postgresD1OwnerEvidence,
} from "../../src/storage/postgres/d1-lifecycle.ts";
import {
  type D1FixtureHistory,
  type D1FixturePlan,
  d1FixtureAction,
  d1FixtureName,
  d1FixturePath,
  d1FixtureRead,
} from "../../ui/contracts/d1-fixture.ts";

const accountId = "11111111111111111111111111111111";
const listPath = "?page=1&per_page=10";
const collection = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database`;
const hostedToken = "synthetic-d1-executor";
const ownerToken = "synthetic-d1-independent-owner";

/** Synthetic service token for the simulated Neon D1 reads. */
export const d1FixtureReadToken = "d1-fixture-read-only".repeat(2);
/** Separate synthetic service token for simulated Neon reviews and approvals. */
export const d1FixtureActionToken = "d1-fixture-actions-only".repeat(2);
/** Service credentials for the empty read-only shell projections. */
export const fixtureReadTokens = {
  "/api/history": "fixture-oci-history-only".repeat(2),
  "/api/inventory": "fixture-oci-inventory-only".repeat(2),
  "/api/inventory/oci-storage": "fixture-oci-allowance-only".repeat(2),
} as const;

/** The host fixture only accepts a numeric port on a disposable local database. */
async function installLedger() {
  const port = Number(process.env.BERTH_TEST_POSTGRES_PORT);
  assert.ok(
    Number.isInteger(port) && port > 0 && port <= 65535,
    "A disposable loopback Postgres port is required",
  );
  const config = {
    host: "127.0.0.1",
    port,
    database: "neondb",
    password: "berth-test-only",
    ssl: false,
    connectionTimeoutMillis: 1500,
    query_timeout: 3000,
  };
  const admin = new pg.Pool({ ...config, user: "postgres" });
  const executor = new pg.Pool({ ...config, user: "berth_d1_executor" });
  const owner = new pg.Pool({ ...config, user: "berth_d1_owner_evidence" });
  let installed = false;

  /** Remove only the schema and roles this fixture installed. */
  async function close() {
    try {
      await Promise.all([executor.end(), owner.end()]);
      if (installed)
        await admin.query(
          "DROP SCHEMA berth_d1 CASCADE; DROP ROLE berth_d1_executor, berth_d1_owner_evidence",
        );
    } finally {
      await admin.end();
    }
  }

  try {
    const schema = await readFile(
      new URL("../../sql/d1-lifecycle.sql", import.meta.url),
      "utf8",
    );
    await admin.query(schema);
    installed = true;
    await admin.query(
      "ALTER ROLE berth_d1_executor WITH LOGIN PASSWORD 'berth-test-only'; ALTER ROLE berth_d1_owner_evidence WITH LOGIN PASSWORD 'berth-test-only'",
    );
    return { executor, owner, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Set a fresh window for just one approved fixture action. */
function windowFor(id = randomUUID()) {
  const now = Date.now();
  return {
    id,
    opensAt: new Date(now).toISOString(),
    closesAt: new Date(now + 300_000).toISOString(),
  };
}

/** Present evidence and its provenance without exposing authorization material or transport details. */
function historyView(
  record: D1History,
  related: string | null,
): D1FixtureHistory {
  return {
    kind: "history",
    id: record.id,
    action: record.action,
    related,
    name: record.name,
    uuid: record.ownership?.uuid ?? null,
    outcome: record.outcome,
    needsAttention: record.needsAttention,
    authorizedAt: record.authorizedAt,
    presenceAt:
      record.action === "create" && record.outcome === "succeeded"
        ? record.settledAt
        : null,
    removalAt:
      record.action === "delete" && record.outcome === "succeeded"
        ? record.settledAt
        : null,
    ownerDeleteAt: record.ownerRemoval?.acknowledgment.observedAt ?? null,
    ownerAbsenceAt: record.ownerRemoval?.listing.observedAt ?? null,
    used: record.requests.length,
    limit: record.action === "create" ? 2 : 3,
  };
}

/** Keep the provider state outside both simulated Neon instances and preserve the exact request audit. */
function interceptedD1(deleteFails: boolean) {
  const target = { accountId, name: d1FixtureName, uuid: randomUUID() };
  const replacement = { ...target, uuid: randomUUID() };
  const databases = new Map<string, D1DatabaseIdentity>();
  const calls: string[] = [];
  /** Produce Cloudflare-shaped results from the shared in-memory provider state. */
  const wire = (actor: "hosted" | "owner", token: string) =>
    d1Management({
      accountId,
      name: d1FixtureName,
      token,
      send: async (url, init) => {
        assert.equal(init.headers.Authorization, `Bearer ${token}`);
        assert.equal(init.signal.aborted, false);
        if (init.method === "POST" && url === collection) {
          calls.push(`${actor} create`);
          assert.equal(actor, "hosted");
          assert.equal(init.body, JSON.stringify({ name: target.name }));
          assert.equal(databases.size, 0);
          databases.set(target.uuid, target);
          return Response.json({ success: true, errors: [], result: target });
        }
        if (init.method === "GET" && url === collection + listPath) {
          calls.push(`${actor} inventory`);
          return Response.json({
            success: true,
            errors: [],
            result: [...databases.values()],
            result_info: {
              page: 1,
              per_page: 10,
              count: databases.size,
              total_count: databases.size,
            },
          });
        }
        assert.equal(url, `${collection}/${target.uuid}`);
        assert.equal(databases.has(target.uuid), true);
        if (init.method === "GET") {
          calls.push(`${actor} get`);
          return Response.json({ success: true, errors: [], result: target });
        }
        assert.equal(init.method, "DELETE");
        calls.push(`${actor} delete`);
        if (actor === "hosted" && deleteFails)
          return new Response(null, { status: 503 });
        databases.delete(target.uuid);
        databases.set(replacement.uuid, replacement);
        return Response.json({ success: true, errors: [], result: null });
      },
    });

  /** Prove emptiness while this dedicated fixture excludes every database write other than lifecycle calls. */
  function emptiness(scope: ReturnType<typeof windowFor>): D1FixtureEmptiness {
    assert.equal(databases.get(target.uuid), target);
    return {
      source: "synthetic-fixture",
      target,
      observedAt: scope.opensAt,
      writeExcludedUntil: scope.closesAt,
      empty: true,
      writeExcluded: true,
    };
  }

  return {
    target,
    replacement,
    calls,
    emptiness,
    hosted: wire("hosted", hostedToken),
    owner: wire("owner", ownerToken),
    /** Verify the exact replacement remains behind after teardown. */
    remaining: () => [...databases.keys()],
  };
}

/** Use actual D1 use cases and restricted Postgres adapters behind a simulated Neon listener. */
export async function d1HostingFixture(deleteFails: boolean) {
  const store = await installLedger();
  const provider = interceptedD1(deleteFails);
  const scheduleKey = randomUUID();
  const app = () =>
    d1Lifecycle(postgresD1Ledger(store.executor), provider.hosted);
  let reviewed: (D1ProvisioningApproval | D1TeardownApproval) | undefined;

  /** Refresh endpoints while retaining approvals and execution state in Postgres. */
  function compose() {
    const lifecycle = app();
    return {
      api: {
        async fetch(request: Request) {
          const url = new URL(request.url);
          const post = request.method === "POST";
          const authorization = request.headers.get("authorization");
          const service =
            url.pathname === d1FixturePath
              ? post
                ? d1FixtureActionToken
                : d1FixtureReadToken
              : fixtureReadTokens[
                  url.pathname as keyof typeof fixtureReadTokens
                ];
          if (!service || authorization !== `Bearer ${service}`)
            return new Response(null, { status: 401 });
          if (!post && request.method !== "GET")
            return new Response(null, { status: 405 });
          if (url.pathname !== d1FixturePath) {
            if (request.method !== "GET")
              return new Response(null, { status: 404 });
            // Existing read-only shell endpoints see another empty service.
            if (url.pathname === "/api/history")
              return Response.json({ items: [], next: null });
            if (url.pathname === "/api/inventory")
              return Response.json({
                items: [],
                next: null,
                coverage: "complete",
                offering: "oci-object-storage-bucket",
              });
            if (url.pathname === "/api/inventory/oci-storage")
              return Response.json({
                attemptedAt: new Date().toISOString(),
                gap: "oci-unavailable",
                reading: null,
              });
            return new Response(null, { status: 404 });
          }
          let command: ReturnType<typeof d1FixtureAction>;
          try {
            command = post
              ? !url.search &&
                request.headers.get("content-type") === "application/json"
                ? d1FixtureAction(
                    await boundedJson(
                      request.body,
                      AbortSignal.any([
                        request.signal,
                        AbortSignal.timeout(1000),
                      ]),
                      128,
                    ),
                  )
                : null
              : d1FixtureRead(url);
          } catch {
            command = null;
          }
          if (!command) return new Response(null, { status: 400 });
          const rejected = () =>
            Response.json({ kind: "rejected" }, { status: 409 });
          switch (command.action) {
            case "inventory": {
              const [row] = await lifecycle.inventory();
              return Response.json({
                kind: "inventory",
                entry: row
                  ? {
                      id: row.instanceId,
                      name: row.target.name,
                      uuid: row.target.uuid,
                      presence: row.presence,
                    }
                  : null,
              });
            }
            case "history": {
              const record = await lifecycle.history(command.id);
              if (!record) return new Response(null, { status: 404 });
              const related =
                record.action === "delete"
                  ? record.instanceId
                  : ((
                      await store.executor.query<{ id: string }>(
                        "SELECT id FROM berth_d1.operation WHERE provisioning_id = $1",
                        [record.id],
                      )
                    ).rows[0]?.id ?? null);
              return Response.json(historyView(record, related));
            }
            case "review-create": {
              if (
                (
                  await store.executor.query(
                    "SELECT id FROM berth_d1.operation LIMIT 1",
                  )
                ).rowCount
              )
                return rejected();
              const scope = windowFor();
              reviewed = {
                ...scope,
                requestLimit: 2,
                accountId,
                name: d1FixtureName,
                allowance: {
                  accountId,
                  plan: "free",
                  expectedName: d1FixtureName,
                },
              };
              return Response.json({
                kind: "plan",
                action: "create",
                id: scope.id,
                closesAt: scope.closesAt,
                limit: 2,
                name: d1FixtureName,
                uuid: null,
              } satisfies D1FixturePlan);
            }
            case "review-delete": {
              const [row] = await lifecycle.inventory();
              if (
                row?.instanceId !== command.id ||
                row.presence !== "verified" ||
                row.target.uuid !== provider.target.uuid
              )
                return rejected();
              const scope = windowFor();
              reviewed = {
                ...scope,
                requestLimit: 3,
                instanceId: row.instanceId,
                proof: provider.emptiness(scope),
              };
              return Response.json({
                kind: "plan",
                action: "delete",
                id: scope.id,
                closesAt: scope.closesAt,
                limit: 3,
                name: d1FixtureName,
                uuid: provider.target.uuid,
              } satisfies D1FixturePlan);
            }
            case "approve": {
              if (reviewed?.id !== command.id) return rejected();
              const approval = reviewed;
              reviewed = undefined;
              const accepted =
                "proof" in approval
                  ? await lifecycle.approveTeardown(approval)
                  : await lifecycle.approveProvisioning(approval);
              return accepted
                ? Response.json({ kind: "approved", id: command.id })
                : rejected();
            }
          }
        },
      },
      schedule: {
        async fetch(request: Request) {
          const url = new URL(request.url);
          if (
            request.method !== "POST" ||
            url.pathname !== "/scheduled" ||
            url.search
          )
            return new Response(null, { status: 404 });
          if (request.headers.get("x-d1-fixture-trigger") !== scheduleKey)
            return new Response(null, { status: 401 });
          let id: unknown;
          try {
            id = await boundedJson(
              request.body,
              AbortSignal.any([request.signal, AbortSignal.timeout(1000)]),
              64,
            );
          } catch {
            return new Response(null, { status: 400 });
          }
          if (!isOperationId(id)) return new Response(null, { status: 400 });
          await lifecycle.deliver(id);
          return new Response(null, { status: 204 });
        },
      },
    };
  }

  return {
    compose,
    scheduleKey,
    history: (id: string) => app().history(id),
    close: store.close,
    calls: provider.calls,
    uuid: provider.target.uuid,
    replacement: provider.replacement.uuid,
    remaining: provider.remaining,
    /** Execute independent cleanup using the second transport identity and evidence-only login. */
    async independentCleanup(teardownId: string) {
      const before = await app().history(teardownId);
      assert.ok(before?.ownership);
      const scope = windowFor();
      const ownerApproval = {
        ...scope,
        requestLimit: 3,
        proof: provider.emptiness(scope),
      };
      const signal = AbortSignal.timeout(5000);
      assert.deepEqual(
        await provider.owner.remove(
          before.ownership,
          ownerApproval.proof,
          signal,
        ),
        {
          kind: "delete-acknowledged",
        },
      );
      const acknowledgedAt = new Date().toISOString();
      await delay(2);
      const reading = await provider.owner.inventory(signal);
      assert.equal(reading.kind, "complete");
      const evidence = {
        source: "synthetic-owner-cleanup",
        instanceId: before.instanceId,
        teardownId,
        ownerApproval,
        acknowledgment: {
          kind: "owner-delete-acknowledged",
          id: randomUUID(),
          observedAt: acknowledgedAt,
          target: provider.target,
        },
        listing: {
          ...reading,
          scope: "unfiltered-account",
          authenticated: true,
          observedAt: new Date().toISOString(),
        },
      } satisfies D1OwnerRemovalEvidence;
      const intake = postgresD1OwnerEvidence(store.owner);
      assert.equal(
        await intake.recordRemoval({
          ...evidence,
          acknowledgment: {
            ...evidence.acknowledgment,
            target: provider.replacement,
          },
        }),
        "rejected",
      );
      assert.deepEqual(await app().history(teardownId), before);
      assert.equal(await intake.recordRemoval(evidence), "recorded");
      assert.equal(await intake.recordRemoval(evidence), "already-recorded");
      assert.deepEqual(await app().history(teardownId), {
        ...before,
        ownerRemoval: evidence,
        needsAttention: false,
      });
      return evidence;
    },
  };
}
