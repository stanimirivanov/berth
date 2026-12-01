import type { RequestSigner } from "oci-common";
import type {
  NameRefreshProvider,
  NameRefreshScope,
} from "../../application/bucket-name-refresh/contract.ts";
import {
  boundedJson,
  discardBody,
  fetchUntilAborted,
  untilAborted,
} from "../../http/bounded-json.ts";
import { listNameRefreshBuckets, managedBucketPageLimit } from "./client.ts";
import { nameRefreshPageHeaders } from "./response-receipt.ts";

const responseLimit = 1024 * 1024;

/** Require each returned compartment to reach the queried root through the same terminal page. */
function hierarchy(root: string, rows: readonly unknown[] | null) {
  if (!rows) return null;
  const parents = new Map<string, string>();
  const compartments: { id: string; lifecycle: unknown }[] = [];
  for (const row of rows) {
    if (
      !row ||
      typeof row !== "object" ||
      !("id" in row) ||
      typeof row.id !== "string" ||
      !("compartmentId" in row) ||
      typeof row.compartmentId !== "string" ||
      !("lifecycleState" in row) ||
      parents.has(row.id)
    )
      return null;
    parents.set(row.id, row.compartmentId);
    compartments.push({ id: row.id, lifecycle: row.lifecycleState });
  }
  const rooted = new Set([root]);
  for (const { id } of compartments) {
    const chain = new Set<string>();
    let cursor = id;
    while (!rooted.has(cursor)) {
      const parent = parents.get(cursor);
      if (parent === undefined || chain.has(cursor)) return null;
      chain.add(cursor);
      cursor = parent;
    }
    for (const member of chain) rooted.add(member);
  }
  return compartments;
}

/** Restrict discovery and listings to signed, terminal reads in the configured home region. */
export function ociBucketNameRefresh(
  configured: NameRefreshScope & { compartment: string },
  signer: RequestSigner,
  send: typeof fetch = fetch,
): NameRefreshProvider {
  /** Check the configured scope before deriving either provider URL. */
  function check(scope: NameRefreshScope) {
    if (
      scope.tenancy !== configured.tenancy ||
      scope.region !== configured.region ||
      scope.namespace !== configured.namespace
    )
      throw Error("Unexpected refresh scope");
  }

  /** Send the fixed Identity discovery request and read at most one terminal page. */
  async function inspectIdentity(uri: string, signal: AbortSignal) {
    const headers = new Headers();
    const method = "GET" as const;
    const started = Date.now();
    await untilAborted(signal, () =>
      signer.signHttpRequest({ uri, method, headers }),
    );
    const response = await fetchUntilAborted(signal, () =>
      send(uri, {
        method,
        headers,
        signal,
        cache: "no-store",
        redirect: "error",
      }),
    );
    try {
      if (response.status !== 200) throw Error("OCI name refresh unavailable");
      const page = nameRefreshPageHeaders(
        response.headers,
        started,
        Date.now(),
      );
      if (!page.receipt) return { ...page, items: null };
      let items: unknown;
      try {
        items = await boundedJson(response.body, signal, responseLimit);
      } catch {
        signal.throwIfAborted();
        items = null;
      }
      return { ...page, items };
    } finally {
      if (!response.bodyUsed) discardBody(response.body);
    }
  }

  /** Bound the page and attach its committed scope for durable validation. */
  function readPage({
    nextPage,
    receipt,
    items,
  }: ReturnType<typeof nameRefreshPageHeaders> & { items: unknown }) {
    return {
      context: { scope: configured, coverage: "complete", nextPage, receipt },
      items:
        Array.isArray(items) && items.length <= managedBucketPageLimit
          ? items
          : null,
    };
  }

  return {
    /** Ask Identity for all accessible and inaccessible descendants in one terminal page. */
    async discover(scope, signal) {
      check(scope);
      const url = new URL(
        `https://identity.${scope.region}.oci.oraclecloud.com/20160918/compartments`,
      );
      url.searchParams.set("compartmentId", scope.tenancy);
      url.searchParams.set("accessLevel", "ANY");
      url.searchParams.set("compartmentIdInSubtree", "true");
      url.searchParams.set("limit", String(managedBucketPageLimit));
      const { context, items } = readPage(
        await inspectIdentity(url.href, signal),
      );
      const compartments = hierarchy(scope.tenancy, items);
      return {
        ...context,
        compartments: compartments?.some(
          ({ id }) => id === configured.compartment,
        )
          ? compartments
          : null,
      };
    },
    /** Bind every returned bucket to the exact namespace and accepted compartment. */
    async list(scope, compartment, signal) {
      check(scope);
      if (
        compartment !== scope.tenancy &&
        !/^ocid1\.compartment\.oc1\.\.[a-z0-9]{8,}$/.test(compartment)
      )
        throw Error("Invalid refresh compartment");
      const { context, items } = readPage(
        await listNameRefreshBuckets(
          { ...scope, compartment },
          signer,
          signal,
          send,
        ),
      );
      const buckets = items?.map((row: unknown) =>
        row &&
        typeof row === "object" &&
        "compartmentId" in row &&
        row.compartmentId === compartment &&
        "namespace" in row &&
        row.namespace === scope.namespace &&
        "name" in row
          ? row.name
          : null,
      );
      return { ...context, compartment, names: buckets };
    },
  };
}
