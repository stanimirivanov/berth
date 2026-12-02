import {
  isSetupOcid,
  isSetupOciRegion,
  type OciCredential,
  ociRecord,
} from "../contracts/setup-oci.js";

const algorithm = "RSASSA-PKCS1-v1_5";
const signedHeaders = "(request-target) host x-date";
const encoder = new TextEncoder();
const pem =
  /^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END \1-----(?:\r?\nOCI_API_KEY)?$/;

/** Admit only an OCI API key with bounded, supported signing inputs. */
export function ociCredential(value: unknown): OciCredential | undefined {
  const input = ociRecord(value);
  if (
    !input ||
    Object.keys(input).length !== 5 ||
    !isSetupOcid(input.tenancyId, "tenancy") ||
    !isSetupOcid(input.userId, "user") ||
    !isSetupOciRegion(input.region) ||
    typeof input.fingerprint !== "string" ||
    !/^(?:[a-f0-9]{2}:){15}[a-f0-9]{2}$/i.test(input.fingerprint) ||
    typeof input.privateKey !== "string" ||
    input.privateKey.length > 8192 ||
    !pem.test(input.privateKey.trim())
  ) {
    return undefined;
  }
  return {
    tenancyId: input.tenancyId,
    userId: input.userId,
    fingerprint: input.fingerprint.toLowerCase(),
    region: input.region,
    privateKey: input.privateKey.trim(),
  };
}

/** Encode the DER length for a sequence or OCTET STRING around a bounded RSA key. */
function derLength(length: number) {
  if (length < 128) {
    return [length];
  }
  if (length < 256) {
    return [0x81, length];
  }
  return [0x82, length >> 8, length & 0xff];
}

/** Wrap an OCI-generated PKCS#1 RSA key in an unencrypted PKCS#8 PrivateKeyInfo. */
function pkcs8(body: Uint8Array<ArrayBuffer>) {
  const version = [0x02, 0x01, 0x00];
  const rsa = [
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01,
    0x01, 0x05, 0x00,
  ];
  const content = [...version, ...rsa, 0x04, ...derLength(body.length)];
  return Uint8Array.of(
    0x30,
    ...derLength(content.length + body.length),
    ...content,
    ...body,
  );
}

/** Import the unencrypted RSA API key for non-extractable, edge-local signing. */
export async function setupOciSigner(credential: OciCredential) {
  const match = pem.exec(credential.privateKey);
  if (!match?.[2]) {
    throw new Error("Invalid signing key");
  }
  const der = Uint8Array.from(atob(match[2]), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    match[1] === "RSA PRIVATE KEY" ? pkcs8(der) : der,
    { name: algorithm, hash: "SHA-256" },
    false,
    ["sign"],
  );
  if (
    !("modulusLength" in key.algorithm) ||
    Number(key.algorithm.modulusLength) < 2048
  ) {
    throw new Error("Invalid signing key");
  }
  const keyId = `${credential.tenancyId}/${credential.userId}/${credential.fingerprint}`;

  /** Sign the final URL using the OCI GET canonical header format. */
  return async (url: URL) => {
    const date = new Date().toUTCString();
    const canonical = `(request-target): get ${url.pathname}${url.search}\nhost: ${url.host}\nx-date: ${date}`;
    const signed = await crypto.subtle.sign(
      algorithm,
      key,
      encoder.encode(canonical),
    );
    const signature = btoa(String.fromCharCode(...new Uint8Array(signed)));
    return {
      accept: "application/json",
      "x-date": date,
      authorization: `Signature version="1",keyId="${keyId}",algorithm="rsa-sha256",headers="${signedHeaders}",signature="${signature}"`,
    };
  };
}
