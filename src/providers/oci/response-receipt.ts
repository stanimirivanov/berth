/** Validate what OCI served independently of when that data may have been accounted. */
export function responseTime(
  date: string | null,
  started: number,
  observed: number,
) {
  const responded = Date.parse(date ?? "");
  return Number.isFinite(responded) &&
    responded >= started - 30_000 &&
    responded <= observed &&
    new Date(responded).toUTCString() === date
    ? responded
    : null;
}

/** Preserve the terminal header distinction and retain only provenance from this exchange. */
export function nameRefreshPageHeaders(
  headers: Headers,
  started: number,
  observed: number,
) {
  const next = headers.get("opc-next-page");
  const requestId = headers.get("opc-request-id");
  const receipt =
    next === null &&
    requestId &&
    /^[A-Za-z0-9._:/-]{1,256}$/.test(requestId) &&
    responseTime(headers.get("date"), started, observed) !== null &&
    /^application\/json(?:\s*;|$)/i.test(headers.get("content-type") ?? "")
      ? { requestId, observedAt: new Date(observed).toISOString() }
      : null;
  return { nextPage: next ? "present" : next, receipt };
}
