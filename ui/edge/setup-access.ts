import { boundedJson, fetchUntilAborted } from "../../src/http/bounded-json.js";

/** Separate Access application and owner bindings for the Setup artifact. */
export interface SetupAccessBindings {
  BERTH_SETUP_ACCESS_ISSUER?: string;
  BERTH_SETUP_ACCESS_AUDIENCE?: string;
  BERTH_SETUP_OWNER_EMAIL?: string;
}

/** Distinguish a verified owner from denial or unavailable verification. */
type Authorization = "owner" | "unauthorized" | "unavailable";

const accessTeam = /^https:\/\/[a-z\d][a-z\d-]{0,62}\.cloudflareaccess\.com$/;
const base64url = /^[A-Za-z0-9_-]+$/;
const algorithm = "RSASSA-PKCS1-v1_5";

/** Decode one bounded base64url JWT part. */
function decode(part: string) {
  if (!base64url.test(part)) throw Error("Invalid Access token");
  return Uint8Array.from(
    atob(part.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.charCodeAt(0),
  );
}

/** Narrow objects obtained from an untrusted JSON document. */
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Parse a JWT JSON part without trusting its contents. */
function claims(part: string) {
  try {
    return record(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(decode(part)),
      ),
    );
  } catch {
    return undefined;
  }
}

/** Verify the signed Cloudflare Access application assertion at the Pages boundary. */
export async function setupOwner(
  request: Request,
  env: SetupAccessBindings,
  upstream: typeof fetch = fetch,
): Promise<Authorization> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token || token.length > 8192) return "unauthorized";
  const {
    BERTH_SETUP_ACCESS_ISSUER: issuer,
    BERTH_SETUP_ACCESS_AUDIENCE: audience,
    BERTH_SETUP_OWNER_EMAIL: owner,
  } = env;
  if (!issuer || !accessTeam.test(issuer) || !audience || !owner) {
    return "unavailable";
  }
  const [encodedHeader, encodedPayload, signature, ...rest] = token.split(".");
  if (
    !encodedHeader ||
    !encodedPayload ||
    !signature ||
    rest.length ||
    !base64url.test(signature) ||
    signature.length % 4 === 1
  ) {
    return "unauthorized";
  }
  const header = claims(encodedHeader);
  const payload = claims(encodedPayload);
  const now = Math.floor(Date.now() / 1000);
  if (
    header?.alg !== "RS256" ||
    "crit" in header ||
    typeof header.kid !== "string" ||
    !payload ||
    payload.iss !== issuer ||
    payload.type !== "app" ||
    !Array.isArray(payload.aud) ||
    !payload.aud.includes(audience) ||
    typeof payload.email !== "string" ||
    payload.email.toLowerCase() !== owner.toLowerCase() ||
    typeof payload.sub !== "string" ||
    !payload.sub ||
    typeof payload.exp !== "number" ||
    !Number.isSafeInteger(payload.exp) ||
    payload.exp <= now ||
    (payload.nbf !== undefined &&
      (typeof payload.nbf !== "number" ||
        !Number.isSafeInteger(payload.nbf) ||
        payload.nbf > now))
  ) {
    return "unauthorized";
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(3000)]);
  try {
    const response = await fetchUntilAborted(signal, () =>
      upstream(`${issuer}/cdn-cgi/access/certs`, {
        headers: { accept: "application/json" },
        // Workerd returns 3xx responses for the status check below.
        redirect: "manual",
        signal,
      }),
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return "unavailable";
    }
    const jwks = record(await boundedJson(response.body, signal, 64 * 1024));
    if (!Array.isArray(jwks?.keys)) return "unavailable";
    const key = jwks.keys
      .map(record)
      .find(
        (candidate) =>
          candidate &&
          candidate.kid === header.kid &&
          candidate.kty === "RSA" &&
          candidate.alg === "RS256" &&
          candidate.use === "sig" &&
          typeof candidate.n === "string" &&
          typeof candidate.e === "string",
      );
    if (!key) return "unauthorized";
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: String(key.n), e: String(key.e) },
      { name: algorithm, hash: "SHA-256" },
      false,
      ["verify"],
    );
    const verified = await crypto.subtle.verify(
      algorithm,
      publicKey,
      decode(signature),
      new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
    );
    return verified && payload.exp > Math.floor(Date.now() / 1000)
      ? "owner"
      : "unauthorized";
  } catch {
    return "unavailable";
  }
}
