import { isBucketName } from "../../../contracts/bucket-review-path.ts";
import {
  type NameRefreshGap,
  type NameRefreshResult,
  type NameRefreshScope,
  nameRefreshListingLimit,
} from "./contract.ts";

/** Decode provider receipts without assuming the adapter returned its declared shape. */
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Accept only authoritative, unpaginated coverage for the exact committed target. */
export function nameRefreshResult(
  scope: NameRefreshScope,
  compartment: string | null,
  reply: unknown,
): NameRefreshResult {
  const incomplete = (gap: NameRefreshGap): NameRefreshResult => ({
    kind: "incomplete",
    gap,
  });
  const result = record(reply);
  if (!result) return incomplete("invalid-reply");
  const target = record(result.scope);
  if (
    !target ||
    target.tenancy !== scope.tenancy ||
    target.region !== scope.region ||
    target.namespace !== scope.namespace ||
    (compartment !== null && result.compartment !== compartment)
  )
    return incomplete("wrong-scope");
  if (result.coverage !== "complete") return incomplete("partial-coverage");
  if (result.nextPage !== null)
    return incomplete(
      typeof result.nextPage === "string" && result.nextPage
        ? "paginated"
        : "invalid-reply",
    );
  const evidence = record(result.receipt);
  if (
    typeof evidence?.requestId !== "string" ||
    !/^[A-Za-z0-9._:/-]{1,256}$/.test(evidence.requestId) ||
    typeof evidence.observedAt !== "string"
  )
    return incomplete("invalid-reply");
  const observed = Date.parse(evidence.observedAt);
  if (
    !Number.isFinite(observed) ||
    new Date(observed).toISOString() !== evidence.observedAt
  )
    return incomplete("invalid-reply");
  const receipt = {
    requestId: evidence.requestId,
    observedAt: evidence.observedAt,
  };

  if (compartment !== null) {
    const names: unknown = result.names;
    if (!Array.isArray(names) || names.length > 100_000)
      return incomplete("invalid-reply");
    const unique = new Set<string>();
    for (const name of names) {
      if (!isBucketName(name) || unique.has(name))
        return incomplete("invalid-reply");
      unique.add(name);
    }
    return { kind: "listing", receipt, names: [...unique] };
  }

  const rows: unknown = result.compartments;
  if (!Array.isArray(rows) || rows.length > 100_000)
    return incomplete("invalid-reply");
  const seen = new Set<string>();
  const compartments = [scope.tenancy];
  for (const value of rows) {
    const row = record(value);
    if (
      typeof row?.id !== "string" ||
      !/^ocid1\.compartment\.oc1\.\.[a-z0-9]{8,}$/.test(row.id) ||
      seen.has(row.id)
    )
      return incomplete("invalid-reply");
    seen.add(row.id);
    if (row.lifecycle === "ACTIVE") compartments.push(row.id);
    else if (row.lifecycle !== "DELETED")
      return incomplete("compartment-lifecycle-unverified");
  }
  return compartments.length <= nameRefreshListingLimit
    ? { kind: "discovery", receipt, compartments }
    : { kind: "discovery-over-limit", receipt, required: compartments.length };
}
