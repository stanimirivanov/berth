import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { setupAccessBindings, setupPublicKeys } from "./setup.ts";

const tenancy = {
  id: "ocid1.tenancy.oc1..aaaaexample",
  name: "Example tenancy",
};
const compartment = {
  id: "ocid1.compartment.oc1..aaabexample",
  name: "Managed-Storage",
};
const otherCompartment = {
  id: "ocid1.compartment.oc1..aaacexample",
  name: "other_storage",
};
const region = "eu-frankfurt-1";
const namespace = "syntheticnamespace";
const identity = `https://identity.${region}.oci.oraclecloud.com/20160918`;
const storage = `https://objectstorage.${region}.oraclecloud.com`;
const initial = generateKeyPairSync("rsa", { modulusLength: 2048 });
const replacement = generateKeyPairSync("rsa", { modulusLength: 2048 });
const initialFingerprint = "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99";
const replacementFingerprint =
  "11:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99";
const userId = "ocid1.user.oc1..aaadexample";
const pages = {
  accountId: "2".repeat(32),
  origin: "https://berth.example.test",
};

/** Generate OCI API keys only for the signed HTTP fixtures and browser journeys. */
export const ociFixture = {
  initial: {
    tenancyId: tenancy.id,
    userId,
    fingerprint: initialFingerprint,
    region,
    privateKey:
      initial.privateKey.export({ format: "pem", type: "pkcs1" }) +
      "OCI_API_KEY\n",
  },
  replacement: {
    tenancyId: tenancy.id,
    userId,
    fingerprint: replacementFingerprint,
    region,
    privateKey: replacement.privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
  },
  target: { tenancy, region, namespace, compartment },
  otherCompartment,
  pages,
};

/** Assert the documented OCI GET signature against the independently generated RSA key. */
function verifyRequest(url: URL, init: RequestInit | undefined) {
  assert.equal(init?.method, "GET");
  assert.equal(init?.cache, "no-store");
  assert.equal(init?.redirect, "error");
  assert.equal(init?.body, undefined);
  const headers = new Headers(init?.headers);
  const authorization = headers.get("authorization") ?? "";
  const parts =
    /^Signature version="1",keyId="([^"]+)",algorithm="rsa-sha256",headers="\(request-target\) host x-date",signature="([A-Za-z0-9+/=]+)"$/.exec(
      authorization,
    );
  assert.ok(parts?.[1] && parts[2], "expected an OCI GET signature");
  const [submittedTenancy, submittedUser, fingerprint] = parts[1].split("/");
  assert.equal(submittedTenancy, tenancy.id);
  assert.equal(submittedUser, userId);
  assert.ok(
    fingerprint === initialFingerprint ||
      fingerprint === replacementFingerprint,
  );
  const date = headers.get("x-date") ?? "";
  assert.ok(Math.abs(Date.now() - Date.parse(date)) < 60_000);
  const signed = `(request-target): get ${url.pathname}${url.search}\nhost: ${url.host}\nx-date: ${date}`;
  assert.ok(
    verify(
      "RSA-SHA256",
      Buffer.from(signed),
      fingerprint === initialFingerprint
        ? initial.publicKey
        : replacement.publicKey,
      Buffer.from(parts[2], "base64"),
    ),
    "OCI signature does not cover the actual request",
  );
  return fingerprint;
}

/** Serve only known signed read operations and synthetic Cloudflare Access keys. */
export function setupOciProvider() {
  const requests: string[] = [];
  const fixture = {
    requests,
    revoked: false,
    compartmentAvailable: true,
    largeCompartmentList: false,
    homeRegion: region,
    namespace,
    fetch: (async (input, init): Promise<Response> => {
      const url = new URL(String(input));
      if (url.origin === setupAccessBindings.BERTH_SETUP_ACCESS_ISSUER) {
        return setupPublicKeys(input);
      }
      const fingerprint = verifyRequest(url, init);
      const scope = `${url.origin}${url.pathname}`;
      requests.push(url.href);
      if (fixture.revoked && fingerprint === initialFingerprint) {
        return Response.json(
          { code: "NotAuthenticated", message: "private diagnostic" },
          { status: 401 },
        );
      }
      switch (scope) {
        case `${identity}/tenancies/${tenancy.id}`:
          return Response.json(tenancy);
        case `${identity}/tenancies/${tenancy.id}/regionSubscriptions`:
          return Response.json([
            {
              regionName: fixture.homeRegion,
              isHomeRegion: true,
              status: "READY",
            },
          ]);
        case `${storage}/n`:
          return Response.json(fixture.namespace);
        case `${identity}/compartments`:
          assert.equal(url.searchParams.get("compartmentId"), tenancy.id);
          assert.equal(url.searchParams.get("accessLevel"), "ACCESSIBLE");
          assert.equal(url.searchParams.get("compartmentIdInSubtree"), "true");
          assert.equal(url.searchParams.get("lifecycleState"), "ACTIVE");
          assert.equal(url.searchParams.get("limit"), "100");
          if (url.searchParams.has("name")) {
            const name = url.searchParams.get("name");
            return Response.json(
              [compartment, otherCompartment]
                .filter((entry) => entry.name === name)
                .map((entry) => ({ ...entry, lifecycleState: "ACTIVE" })),
            );
          }
          if (fixture.largeCompartmentList) {
            const page = url.searchParams.get("page");
            const index =
              page === null ? 0 : Number(/^limited\+(\d+)=$/.exec(page)?.[1]);
            assert.ok(Number.isInteger(index) && index >= 0);
            if (index === 10) {
              return Response.json([
                { ...compartment, lifecycleState: "ACTIVE" },
              ]);
            }
            return Response.json(index === 0 ? [otherCompartment] : [], {
              headers: { "opc-next-page": `limited+${index + 1}=` },
            });
          }
          if (url.searchParams.has("page")) {
            assert.equal(url.searchParams.get("page"), "next+page=");
            return Response.json([
              {
                ...compartment,
                compartmentId: tenancy.id,
                lifecycleState: "ACTIVE",
              },
            ]);
          }
          return Response.json(
            [{ ...otherCompartment, compartmentId: tenancy.id }],
            { headers: { "opc-next-page": "next+page=" } },
          );
        case `${identity}/compartments/${otherCompartment.id}`:
          return Response.json({
            ...otherCompartment,
            compartmentId: tenancy.id,
            lifecycleState: "ACTIVE",
          });
        case `${identity}/compartments/${compartment.id}`:
          if (fixture.compartmentAvailable) {
            return Response.json({
              ...compartment,
              compartmentId: tenancy.id,
              lifecycleState: "ACTIVE",
            });
          }
          return Response.json(
            { code: "NotAuthorizedOrNotFound" },
            { status: 404 },
          );
        case `${storage}/n/${fixture.namespace}/b`:
          assert.ok(
            [compartment.id, otherCompartment.id].includes(
              url.searchParams.get("compartmentId") ?? "",
            ),
          );
          assert.equal(url.searchParams.get("limit"), "1");
          assert.equal(url.searchParams.size, 2);
          return Response.json([]);
        default:
          throw new Error("Unexpected OCI request");
      }
    }) satisfies typeof fetch,
  };
  return fixture;
}
