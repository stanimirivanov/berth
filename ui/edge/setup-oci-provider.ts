import {
  boundedJson,
  discardBody,
  fetchUntilAborted,
} from "../../src/http/bounded-json.js";
import { responseTime } from "../../src/providers/oci/response-receipt.js";
import {
  isSetupOciCompartmentName,
  isSetupOciNamespace,
  type OciAccessReason,
  type OciCredential,
  type OciResource,
  type OciScope,
  type OciTarget,
  ociRecord,
  ociResource,
} from "../contracts/setup-oci.js";
import { setupOciSigner } from "./setup-oci-signing.js";

/** Categories produced by OCI signing and scope verification. */
type VerificationFailure = Exclude<
  OciAccessReason,
  "credential-unavailable" | "custody-unavailable" | "provider-unavailable"
>;

/** Carry a safe category for failed OCI access without retaining response details. */
export class OciAccessError extends Error {
  constructor(readonly reason: VerificationFailure) {
    super(reason);
  }
}

/** Qualified Object Storage receipt kept in memory until the ledger records its digest. */
export interface SetupOciResponseReceipt {
  requestId: string;
  chargedAt: string;
}

/** Read the verified commercial OCI scope inside one freshly claimed permit. */
export async function ociProvider(
  credential: OciCredential,
  signal: AbortSignal,
  deadline: number,
  upstream: typeof fetch,
  receive: (receipt: SetupOciResponseReceipt) => void,
) {
  const { tenancyId, region } = credential;
  const sign = await setupOciSigner(credential).catch(() => {
    throw new OciAccessError("credential-rejected");
  });
  const identity = `https://identity.${region}.oci.oraclecloud.com/20160918`;
  const storage = `https://objectstorage.${region}.oraclecloud.com`;

  /** Bound each response and share the deadline for the entire verification. */
  async function get(
    url: URL,
    denied: VerificationFailure,
    objectStorage = false,
  ) {
    const headers = await sign(url);
    if (performance.now() >= deadline) {
      throw new Error("OCI Setup permit expired");
    }
    const started = Date.now();
    const response = await fetchUntilAborted(signal, () =>
      upstream(url, {
        method: "GET",
        headers,
        cache: "no-store",
        redirect: "error",
        signal,
      }),
    );
    if (objectStorage) {
      const observed = Date.now();
      const requestId = response.headers.get("opc-request-id");
      if (
        requestId &&
        /^[A-Za-z0-9._:/-]{1,256}$/.test(requestId) &&
        responseTime(response.headers.get("date"), started, observed) !==
          null &&
        /^application\/json(?:\s*;|$)/i.test(
          response.headers.get("content-type") ?? "",
        )
      ) {
        receive({ requestId, chargedAt: new Date(observed).toISOString() });
      }
    }
    if (!response.ok) {
      discardBody(response.body);
      if (response.status === 401) {
        throw new OciAccessError("credential-rejected");
      }
      if (response.status === 403 || response.status === 404) {
        throw new OciAccessError(denied);
      }
      throw new Error("OCI read unavailable");
    }
    return {
      value: await boundedJson(response.body, signal, 512 * 1024),
      next: response.headers.get("opc-next-page"),
    };
  }

  /** Verify the tenancy and its ready home subscription for the separately verified namespace. */
  async function scope(namespace: string): Promise<OciScope> {
    const tenancyUrl = `${identity}/tenancies/${tenancyId}`;
    const tenancy = ociResource(
      (await get(new URL(tenancyUrl), "tenancy-inaccessible")).value,
      "tenancy",
    );
    if (tenancy?.id !== tenancyId) {
      throw new OciAccessError("tenancy-inaccessible");
    }
    const { value: subscriptions } = await get(
      new URL(`${tenancyUrl}/regionSubscriptions`),
      "tenancy-inaccessible",
    );
    if (!Array.isArray(subscriptions)) {
      throw new Error("Invalid OCI region subscriptions");
    }
    const home = subscriptions
      .map(ociRecord)
      .filter((entry) => entry?.isHomeRegion === true);
    if (
      home.length !== 1 ||
      home[0]?.regionName !== region ||
      home[0].status !== "READY"
    ) {
      throw new OciAccessError("home-region-mismatch");
    }
    return { tenancy, region, namespace };
  }

  /** Verify GetNamespace without adding a compartment filter to the signed request. */
  async function verifyNamespace(expected: string) {
    const { value: namespace } = await get(
      new URL(`${storage}/n`),
      "namespace-mismatch",
      true,
    );
    if (!isSetupOciNamespace(namespace) || namespace !== expected) {
      throw new OciAccessError("namespace-mismatch");
    }
  }

  /** Return up to ten verified pages within the tenancy, optionally filtered by exact name. */
  async function compartments(name?: string) {
    const url = new URL(`${identity}/compartments`);
    url.search = new URLSearchParams({
      compartmentId: tenancyId,
      accessLevel: "ACCESSIBLE",
      compartmentIdInSubtree: "true",
      lifecycleState: "ACTIVE",
      limit: "100",
      ...(name === undefined ? {} : { name }),
    }).toString();
    const resources = new Map<string, OciResource>();
    const cursors = new Set<string>();
    let moreCompartments = false;
    for (let page = 0; page < 10; page++) {
      const { value, next } = await get(url, "target-inaccessible");
      if (!Array.isArray(value) || value.length > 100) {
        throw new Error("Invalid OCI compartment list");
      }
      for (const item of value) {
        const resource = ociResource(item, "compartment");
        const lifecycle = ociRecord(item)?.lifecycleState;
        if (
          !resource ||
          !isSetupOciCompartmentName(resource.name) ||
          (name !== undefined && resource.name !== name) ||
          (lifecycle !== undefined && lifecycle !== "ACTIVE")
        ) {
          throw new Error("Invalid OCI compartment");
        }
        resources.set(resource.id, resource);
      }
      moreCompartments = next !== null;
      if (next === null) {
        break;
      }
      if (!next || next.length > 1024 || cursors.has(next)) {
        throw new Error("Invalid OCI cursor");
      }
      cursors.add(next);
      url.searchParams.set("page", next);
    }
    return {
      compartments: [...resources.values()].sort(
        (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      ),
      moreCompartments,
    };
  }

  /** Confirm active membership in the pinned tenancy before asking Object Storage about the compartment. */
  async function target(
    verified: OciScope,
    compartmentId: string,
  ): Promise<OciTarget> {
    const { value } = await get(
      new URL(`${identity}/compartments/${compartmentId}`),
      "target-inaccessible",
    );
    const compartment = ociResource(value, "compartment");
    if (
      compartment?.id !== compartmentId ||
      !isSetupOciCompartmentName(compartment.name) ||
      ociRecord(value)?.lifecycleState !== "ACTIVE"
    ) {
      throw new OciAccessError("target-inaccessible");
    }
    const membership = await compartments(compartment.name);
    if (!membership.compartments.some(({ id }) => id === compartmentId)) {
      throw new OciAccessError("target-inaccessible");
    }
    const buckets = new URL(`${storage}/n/${verified.namespace}/b`);
    buckets.search = new URLSearchParams({
      compartmentId,
      limit: "1",
    }).toString();
    const { value: listed } = await get(buckets, "target-inaccessible", true);
    if (
      !Array.isArray(listed) ||
      listed.length > 1 ||
      !listed.every((item) => {
        const bucket = ociRecord(item);
        return (
          bucket?.namespace === verified.namespace &&
          bucket.compartmentId === compartmentId &&
          typeof bucket.name === "string" &&
          bucket.name.length > 0
        );
      })
    ) {
      throw new Error("Invalid OCI bucket list");
    }
    return { ...verified, compartment };
  }

  return { scope, compartments, target, verifyNamespace };
}
