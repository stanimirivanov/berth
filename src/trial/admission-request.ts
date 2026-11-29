import { boundedJson, requestBodySignal } from "../http/bounded-json.ts";

/** Proves that the original request body reached EOF and passed the route's shape check. */
const checked = Symbol("checked admission request");

/** A bounded and syntactically valid preview token. Signature and binding are checked by the API. */
export type TrialPreviewToken = Readonly<{
  payload: string;
  signature: string;
}>;

/** The validated admission envelope still needs authorization and signed-token verification. */
export type TrialAdmissionRequest = {
  readonly [checked]: true;
  readonly request: Request;
} & (
  | { readonly path: "/preview" }
  | { readonly path: "/submit"; readonly preview: TrialPreviewToken }
);

/** Distinguish an already-read envelope from a Fetch-compatible request. */
export function isTrialAdmissionRequest(
  input: Request | TrialAdmissionRequest,
): input is TrialAdmissionRequest {
  return checked in input;
}

/** Require the JSON media type and a complete object within the body deadline. */
export async function readTrialObject(
  request: Request,
  expiresAt: number,
  clock: () => number,
) {
  const receivedAt = clock();
  if (
    request.headers.get("content-type") !== "application/json" ||
    !Number.isFinite(receivedAt)
  )
    throw Error();
  const signal = requestBodySignal(request, expiresAt - receivedAt);
  const value = await boundedJson(
    request.body,
    signal,
    2048,
    undefined,
    2048 + 128,
  );
  signal.throwIfAborted();
  const now = clock();
  if (
    request.signal.aborted ||
    !Number.isFinite(now) ||
    now >= expiresAt ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  )
    throw Error();
  return value as Record<string, unknown>;
}

/** Inspect an authenticated request once before acquiring any live execution ports. */
export async function readTrialAdmission(
  request: Request,
  expiresAt: number,
  clock: () => number,
): Promise<TrialAdmissionRequest> {
  const path = new URL(request.url).pathname;
  const body = await readTrialObject(request, expiresAt, clock);
  const keys = Object.keys(body);
  if (path === "/preview" && keys.length === 0)
    return Object.freeze({ [checked]: true, request, path } as const);
  if (
    path === "/submit" &&
    keys.length === 1 &&
    keys[0] === "preview" &&
    typeof body.preview === "string" &&
    body.preview.length > 0 &&
    body.preview.length <= 1024
  ) {
    const [payload, signature, extra] = body.preview.split(".");
    if (payload && signature && extra === undefined)
      return Object.freeze({
        [checked]: true,
        request,
        path,
        preview: Object.freeze({ payload, signature }),
      } as const);
  }
  throw Error();
}

/** Both HTTP boundaries return the same redacted refusal for an invalid envelope or preview. */
export function invalidTrialAdmission() {
  return Response.json(
    { error: "invalid-request-or-preview" },
    {
      status: 400,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  );
}
