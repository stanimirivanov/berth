import type { RequestSigner } from "oci-common";
import { validTimestamp } from "../../../contracts/history-fields.ts";
import {
  boundedJson,
  discardBody,
  fetchUntilAborted,
  untilAborted,
} from "../../http/bounded-json.ts";

/** Closed metric vocabulary: operational bucket coverage only, never billing. */
export const metricNames = [
  "StoredBytes",
  "ObjectCount",
  "AllRequests",
] as const;
/** One allowed OCI Object Storage metric. */
export type MetricName = (typeof metricNames)[number];
/** Persisted ownership and verified upload time, never taken from an HTTP caller. */
export interface UsageTarget {
  bucketId: string;
  bucket: string;
  compartment: string;
  uploadedAt: number;
}
/** Explicit unknown values cannot be mistaken for a measured zero. */
export interface MetricObservation {
  metric: MetricName;
  status: "known" | "unknown";
  value: number | null;
  sourceAt: string | null;
  observedAt: string;
}

/** Fixed one-hour windows; gauges use maxima, request counts use interval sums. */
export function usageQuery(
  metric: MetricName,
  target: UsageTarget,
  now: number,
) {
  if (
    !metricNames.includes(metric) ||
    !/^ocid1\.bucket\.[A-Za-z0-9._-]{1,200}$/.test(target.bucketId) ||
    !Number.isFinite(target.uploadedAt) ||
    !Number.isFinite(now) ||
    now < target.uploadedAt ||
    now - target.uploadedAt > 14400000
  )
    throw Error("Invalid metric target");
  return {
    namespace: "oci_objectstorage",
    query: `${metric}[1h]{resourceID = "${target.bucketId}"}.groupBy(resourceID, resourceDisplayName${metric === "AllRequests" ? "" : ", tier"}).${metric === "AllRequests" ? "sum" : "max"}()`,
    startTime: new Date(target.uploadedAt).toISOString(),
    endTime: new Date(now).toISOString(),
    resolution: "1h",
  };
}

/** Validate provider data before persistence; never sum tiers or adopt a similarly named bucket. */
export function readMetric(
  metric: MetricName,
  raw: unknown,
  target: UsageTarget,
  now: number,
): MetricObservation {
  const observed = new Date(now);
  const unknown: MetricObservation = {
    metric,
    status: "unknown",
    value: null,
    sourceAt: null,
    observedAt: observed.toISOString(),
  };
  if (!Array.isArray(raw) || raw.length !== 1) return unknown;
  const s = raw[0];
  if (
    s?.namespace !== "oci_objectstorage" ||
    s.name !== metric ||
    s.compartmentId !== target.compartment ||
    s.dimensions?.resourceID !== target.bucketId ||
    s.dimensions?.resourceDisplayName !== target.bucket ||
    (metric !== "AllRequests" &&
      (typeof s.dimensions?.tier !== "string" ||
        s.dimensions.tier.toLowerCase() !== "standard")) ||
    (metric === "AllRequests" && s.dimensions?.tier !== undefined) ||
    !Array.isArray(s.aggregatedDatapoints) ||
    s.aggregatedDatapoints.length > 8
  )
    return unknown;
  // PostgreSQL supplies upload times at microsecond resolution as epoch milliseconds.
  const wholeUploadMs = Math.floor(target.uploadedAt);
  const uploadMicros = Math.round((target.uploadedAt - wholeUploadMs) * 1000);
  const firstCompleteAt =
    wholeUploadMs + Math.floor(uploadMicros / 1000) + 3600000;
  const uploadFraction = String(uploadMicros % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  const observedAt = observed.getTime();
  const points: { value: number; at: number; fraction: string }[] = [];
  for (const p of s.aggregatedDatapoints) {
    const timestamp: unknown = p?.timestamp;
    if (
      !validTimestamp(timestamp) ||
      typeof p?.value !== "number" ||
      !Number.isFinite(p.value) ||
      p.value < 0
    )
      return unknown;
    const at = Date.parse(timestamp);
    // Compare the remaining digits exactly before projecting to PostgreSQL precision.
    const fraction =
      timestamp.match(/\.\d{3}(\d+)/)?.[1]?.replace(/0+$/, "") ?? "";
    if (
      (at > firstCompleteAt ||
        (at === firstCompleteAt && fraction >= uploadFraction)) &&
      (at < observedAt || (at === observedAt && !fraction)) &&
      observedAt - at <= 5400000
    )
      points.push({ value: p.value, at, fraction });
  }
  points.sort((a, b) => {
    if (a.at !== b.at) return b.at - a.at;
    if (a.fraction === b.fraction) return 0;
    return a.fraction < b.fraction ? 1 : -1;
  });
  const latest = points[0];
  const next = points[1];
  if (!latest || (next?.at === latest.at && next.fraction === latest.fraction))
    return unknown;
  const sourceAt = new Date(latest.at).toISOString();
  return {
    ...unknown,
    status: "known",
    value: latest.value,
    sourceAt: sourceAt.replace(
      /Z$/,
      `${latest.fraction.slice(0, 3).replace(/0+$/, "")}Z`,
    ),
  };
}

/** One underlying request per invocation; caller must reserve Monitoring allowance before calling. */
export type UsageTransport = (
  query: ReturnType<typeof usageQuery>,
  signal: AbortSignal,
) => Promise<unknown>;

/** Signed bounded REST transport avoids SDK retries; target and credentials are injected server-side. */
export function monitoringTransport(
  region: string,
  compartment: string,
  signer: RequestSigner,
  fetcher: typeof fetch = fetch,
): UsageTransport {
  if (
    !/^[a-z]{2}-[a-z]+-[1-9]$/.test(region) ||
    !/^ocid1\.compartment\.[A-Za-z0-9._-]{1,200}$/.test(compartment)
  )
    throw Error("Invalid monitoring target");
  const uri = `https://telemetry.${region}.oraclecloud.com/20180401/metrics/actions/summarizeMetricsData?${new URLSearchParams({ compartmentId: compartment })}`;
  return async (query, execution) => {
    const signal = AbortSignal.any([execution, AbortSignal.timeout(5000)]);
    const request = {
      uri,
      method: "POST" as const,
      headers: new Headers({ "content-type": "application/json" }),
      body: JSON.stringify(query),
    };
    await untilAborted(signal, () => signer.signHttpRequest(request));
    const response = await fetchUntilAborted(signal, () =>
      fetcher(uri, {
        method: "POST",
        headers: request.headers,
        body: request.body,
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
      throw Error("Monitoring response unavailable");
    }
    try {
      return await boundedJson(
        response.body,
        signal,
        65536,
        undefined,
        65536 + 128,
      );
    } catch {
      throw Error("Monitoring response unavailable");
    }
  };
}
