import type {
  BucketApproval,
  BucketPlanReview,
} from "../contracts/bucket-review.ts";
import {
  bucketApprovalPath,
  bucketReviewPath,
} from "../contracts/bucket-review-path.ts";
import type { InventoryInstance } from "../contracts/inventory.ts";
import {
  type StorageSnapshot,
  storageAllowance,
  usagePeriod,
} from "../contracts/oci-storage.ts";
import { bucketReviewApi } from "../src/application/bucket-review/api.ts";
import type {
  BucketReviewReader,
  NameObservation,
} from "../src/application/bucket-review/contract.ts";
import { reviewBucket } from "../src/application/bucket-review/review.ts";
import { historyApi } from "../src/application/history/api.ts";
import type {
  HistoryDetail,
  HistoryRead,
} from "../src/application/history/contract.ts";
import { inventoryApi } from "../src/application/inventory/api.ts";
import type { InventoryReader } from "../src/application/inventory/contract.ts";

/** Public, deliberately non-secret bearer accepted only by the loopback fixture adapter. */
export const fixtureOwner = "berth-loopback-fixture-owner".repeat(2);

/** Named cases for browser verification and interactive loopback review. */
export const fixtureNames = {
  accepted: "Fixture.Preview",
  inventory: "Fixture.Managed",
  history: "Fixture.Provisioning",
  collision: "Fixture.Collision",
  exhausted: "Fixture.Exhausted",
  expired: "Fixture.Expired",
  outbound: "Fixture.Outbound",
  account: "Fixture.AccountUnknown",
} as const;

export const fixtureTarget = {
  tenancy: "ocid1.tenancy.oc1..bucketreviewfixture",
  region: "eu-frankfurt-1",
};
const target = fixtureTarget;
const retainedAt = "2026-11-20T09:00:00Z";
const managed: InventoryInstance = {
  instance: "10000000-0000-4000-8000-000000000021",
  operation: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa21",
  displayName: fixtureNames.inventory,
  region: target.region,
  presence: "verified-present",
  observedAt: retainedAt,
  lastVerifiedAt: retainedAt,
  uncertainty: null,
};
const provisioning: InventoryInstance = {
  ...managed,
  instance: "10000000-0000-4000-8000-000000000022",
  operation: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa22",
  displayName: fixtureNames.history,
  presence: "uncertain",
  lastVerifiedAt: null,
  uncertainty: "create-unresolved",
};
const iso = (at: number) => new Date(at).toISOString();

/** Model a saved M04 snapshot, including lag, stale storage and an unknown outbound scope. */
function snapshot(name: string, now: number): StorageSnapshot {
  const { periodStart, periodEnd } = usagePeriod(now);
  const start = Date.parse(periodStart);
  const isExpired = name === fixtureNames.expired;
  const observedAt = iso(isExpired ? now - 7_200_001 : now);
  const accountingCutoff = iso(Math.max(start + 1, now - 300_000));
  return {
    attemptedAt: observedAt,
    gap: null,
    reading: {
      usedBytes:
        name === fixtureNames.exhausted ? storageAllowance : 17_000_000_000,
      limitBytes: storageAllowance,
      observedAt,
      respondedAt: observedAt,
      accountingCutoff: observedAt,
      expiresAt: iso(Date.parse(observedAt) + 7_200_000),
      source: "OCI",
    },
    monthly: {
      requests:
        now >= start + 1 && Date.parse(periodEnd) - now > 1
          ? {
              gap: null,
              reading: {
                sku: "B91627",
                used: name === fixtureNames.exhausted ? 49_900 : 47_501,
                source: "OCI Usage API",
                periodStart,
                periodEnd,
                observedAt: iso(now),
                respondedAt: iso(now),
                reportedThrough: accountingCutoff,
                accountingCutoff,
                coverage: "complete",
                expiresAt: iso(Math.min(Date.parse(periodEnd), now + 600_000)),
              },
            }
          : { gap: "usage-coverage-unverified", reading: null },
      outbound:
        name === fixtureNames.outbound &&
        now >= start + 1 &&
        Date.parse(periodEnd) - now > 1
          ? {
              gap: null,
              reading: {
                sku: "B88327",
                used: 9_600_000,
                source: "OCI Usage API",
                periodStart,
                periodEnd,
                observedAt: iso(now),
                respondedAt: iso(now),
                reportedThrough: accountingCutoff,
                accountingCutoff,
                coverage: "complete",
                expiresAt: iso(Math.min(Date.parse(periodEnd), now + 60_000)),
              },
            }
          : { gap: "outbound-scope-unverified", reading: null },
    },
  };
}

/** Resolve only synthetic records in the fixture's single tenancy and bucket namespace. */
function observeName(name: string, observedAt: string): NameObservation {
  if (name === fixtureNames.collision) return { kind: "collision", observedAt };
  if (name === managed.displayName)
    return { kind: "owned", instance: managed, observedAt };
  if (name === provisioning.displayName)
    return { kind: "owned", instance: provisioning, observedAt };
  return { kind: "available", observedAt };
}

/** Supply complete synthetic name, account, allowance and request evidence without external calls. */
export const bucketReviewFixtureReader: BucketReviewReader = {
  async read(name, now) {
    const observedAt = iso(now);
    const allowances = snapshot(name, now);
    const cutoff = allowances.monthly?.requests.reading?.accountingCutoff;
    return {
      target,
      account:
        name === fixtureNames.account
          ? null
          : {
              ...target,
              observedAt:
                name === fixtureNames.expired
                  ? iso(now - 86_400_000 + 900_000)
                  : observedAt,
              plan: "always-free-only",
            },
      allowances,
      bucket: observeName(name, observedAt),
      requests: cutoff
        ? {
            periodStart: usagePeriod(now).periodStart,
            observedAt,
            dispatches: [
              {
                id: "cutoff",
                reserve: "another-cleanup",
                chargedAt: cutoff,
                dispatchedAt: cutoff,
              },
              { id: "recent", chargedAt: observedAt, dispatchedAt: observedAt },
              {
                id: "uncertain",
                reserve: "another-cleanup",
                chargedAt: null,
                dispatchedAt: cutoff,
              },
            ],
            activeReserves: [{ id: "another-cleanup", requests: 9 }],
          }
        : null,
    };
  },
};

/** Provide the linked History read with fixed synthetic records and delayed provisioning. */
function record(row: InventoryInstance): HistoryDetail {
  const unresolved = row.uncertainty === "create-unresolved" ? 1 : 0;
  return {
    operation: row.operation,
    outcome: unresolved ? "needs-reconciliation" : "succeeded",
    phase: "bucket",
    startedAt: "2026-11-20T08:55:00Z",
    expiresAt: "2026-11-20T10:55:00Z",
    pendingUpload: false,
    cleanupRequested: false,
    objectRemoved: false,
    verdict: "partial",
    budgets: {
      normal: { used: 2, limit: 160 },
      cleanup: { used: 0, limit: 40 },
      monitoring: { used: 0, limit: 20 },
      neon: { used: 0, limit: 100 },
    },
    unresolved: { requests: unresolved, mutations: unresolved },
  };
}

/** A local fixture can opt in to owner approval while the review-only preview stays separate. */
interface BucketWorkflow {
  review(name: string): Promise<BucketPlanReview>;
  approve(id: string): Promise<BucketApproval | null>;
  history: HistoryRead;
  inventory: InventoryReader;
}

/** Serve the same-origin application routes with synthetic evidence. */
export function bucketReviewFixtureApi(
  clock: () => number = Date.now,
  workflow?: BucketWorkflow,
) {
  const review = bucketReviewApi(
    fixtureOwner,
    workflow?.review ??
      ((name) => reviewBucket(name, bucketReviewFixtureReader, clock)),
    workflow?.approve,
  );
  const records = [record(provisioning), record(managed)];
  const historyRead: HistoryRead = {
    async list(before, limit) {
      const remaining = before
        ? records.filter(({ operation }) => operation < before)
        : records;
      const items = remaining.slice(0, limit);
      return {
        items,
        next:
          items.length < remaining.length
            ? (items.at(-1)?.operation ?? null)
            : null,
      };
    },
    async detail(operation) {
      return records.find((entry) => entry.operation === operation) ?? null;
    },
  };
  const history = historyApi(fixtureOwner, workflow?.history ?? historyRead);
  const inventoryRead: InventoryReader = {
    async page(after, limit) {
      const remaining = [managed, provisioning].filter(
        (row) => after == null || after < row.instance,
      );
      const items = remaining.slice(0, limit);
      return {
        items,
        next:
          items.length < remaining.length
            ? (items.at(-1)?.instance ?? null)
            : null,
        coverage: "complete",
        offering: "oci-object-storage-bucket",
      };
    },
  };
  const inventory = inventoryApi(
    fixtureOwner,
    workflow?.inventory ?? inventoryRead,
  );
  return {
    /** Dispatch only the existing owner routes and the opt-in local approval. */
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path === bucketReviewPath || path === bucketApprovalPath)
        return review.fetch(request);
      if (path === "/api/inventory") return inventory.fetch(request);
      if (path === "/api/history" || path.startsWith("/api/history/"))
        return history.fetch(request);
      const headers = {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      const reply = (body: unknown, status: number) =>
        Response.json(body, { status, headers });
      if (path !== "/api/inventory/oci-storage" || request.method !== "GET")
        return reply({ error: "not-found" }, 404);
      if (request.headers.get("authorization") !== `Bearer ${fixtureOwner}`)
        return reply({ error: "unauthorized" }, 401);
      return reply(snapshot(fixtureNames.accepted, clock()), 200);
    },
  };
}
