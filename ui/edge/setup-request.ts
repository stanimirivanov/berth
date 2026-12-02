import { boundedJson, requestBodySignal } from "../../src/http/bounded-json.js";

/** Keep private Setup responses out of caches and disable MIME sniffing. */
export function setupJsonResponse(
  value: unknown,
  status = 200,
  headers?: HeadersInit,
): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.set("x-content-type-options", "nosniff");
  return Response.json(value, { status, headers: responseHeaders });
}

/** Reject conflicting origin evidence and require explicit same-origin writes. */
export function hasSetupRequestOrigin(
  request: Request,
  origin: string,
  write: boolean,
): boolean {
  const supplied = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  return (
    (supplied === origin || (supplied === null && !write)) &&
    (site === null || site === "same-origin" || site === "none")
  );
}

/** Read a JSON request within the shared one-second bound and the route's byte limit. */
export async function readSetupRequestJson(
  request: Request,
  maxBytes: number,
): Promise<{ value: unknown } | { errorStatus: 400 | 415 }> {
  if (
    !/^application\/json(?:\s*;|$)/i.test(
      request.headers.get("content-type") ?? "",
    )
  ) {
    return { errorStatus: 415 };
  }
  try {
    return {
      value: await boundedJson(
        request.body,
        requestBodySignal(request, 1000),
        maxBytes,
      ),
    };
  } catch {
    return { errorStatus: 400 };
  }
}
