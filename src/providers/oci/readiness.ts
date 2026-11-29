import type { RequestSigner } from "oci-common";
import {
  boundedJson,
  discardBody,
  fetchUntilAborted,
  untilAborted,
} from "../../http/bounded-json.ts";

/** Two fixed read-only checks; callers must reserve each individual invocation before calling. */
export function readinessTransport(
  region: string,
  namespace: string,
  compartment: string,
  signer: RequestSigner,
  fetcher: typeof fetch = fetch,
  retainedBucketName?: string,
) {
  if (
    !/^[a-z]{2}-[a-z]+-[1-9]$/.test(region) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(namespace) ||
    !/^ocid1[.]compartment[.]oc1[.][.][A-Za-z0-9]{1,128}$/.test(compartment)
  )
    throw Error("Invalid readiness target");
  const base = `https://objectstorage.${region}.oraclecloud.com`;
  return async (check: "namespace" | "empty") => {
    const uri =
      check === "namespace"
        ? `${base}/n/`
        : `${base}/n/${encodeURIComponent(namespace)}/b?${new URLSearchParams({ compartmentId: compartment, limit: "1" })}`;
    const signal = AbortSignal.timeout(5000),
      request = { uri, method: "GET" as const, headers: new Headers() };
    await untilAborted(signal, () => signer.signHttpRequest(request));
    const response = await fetchUntilAborted(signal, () =>
      fetcher(uri, {
        method: "GET",
        headers: request.headers,
        redirect: "error",
        signal,
      }),
    );
    if (
      response.status !== 200 ||
      response.headers.has("opc-next-page") ||
      !response.body
    ) {
      discardBody(response.body);
      return false;
    }
    const value = await boundedJson(
      response.body,
      signal,
      4096,
      undefined,
      4096 + 128,
    );
    if (check === "namespace") return value === namespace;
    if (!Array.isArray(value)) return false;
    if (!retainedBucketName) return value.length === 0;
    const candidate: unknown = value[0];
    return (
      value.length === 1 &&
      candidate !== null &&
      typeof candidate === "object" &&
      "name" in candidate &&
      candidate.name === retainedBucketName &&
      "namespace" in candidate &&
      candidate.namespace === namespace &&
      "compartmentId" in candidate &&
      candidate.compartmentId === compartment
    );
  };
}
