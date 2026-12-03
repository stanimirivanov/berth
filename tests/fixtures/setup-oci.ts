import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import {
  type SetupOciActivation,
  type SetupOciLedgerStatus,
  type SetupOciOutcome,
  type SetupOciStep,
  type SetupOciWindow,
  setupOciVerificationPath,
} from "../../contracts/setup-oci-verification.ts";
import type { OciSetupDraft } from "../../ui/contracts/setup-oci.ts";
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
    fingerprints: [] as string[],
    qualified: true,
    stallNamespace: false,
    abortedNamespace: false,
    revoked: false,
    compartmentAvailable: true,
    compartmentInTenancy: true,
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
      fixture.fingerprints.push(fingerprint);
      const observed = fixture.qualified
        ? {
            date: new Date().toUTCString(),
            "opc-request-id": randomUUID(),
          }
        : undefined;
      if (fixture.revoked && fingerprint === initialFingerprint) {
        return Response.json(
          { code: "NotAuthenticated", message: "private diagnostic" },
          { status: 401, headers: new Headers(observed) },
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
          if (fixture.stallNamespace) {
            await new Promise<never>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => {
                  fixture.abortedNamespace = true;
                  reject(init.signal?.reason);
                },
                { once: true },
              );
            });
          }
          return Response.json(fixture.namespace, {
            headers: new Headers(observed),
          });
        case `${identity}/compartments`:
          assert.equal(url.searchParams.get("compartmentId"), tenancy.id);
          assert.equal(url.searchParams.get("accessLevel"), "ACCESSIBLE");
          assert.equal(url.searchParams.get("compartmentIdInSubtree"), "true");
          assert.equal(url.searchParams.get("lifecycleState"), "ACTIVE");
          assert.equal(url.searchParams.get("limit"), "100");
          if (url.searchParams.has("name")) {
            const name = url.searchParams.get("name");
            return Response.json(
              [
                ...(fixture.compartmentInTenancy ? [compartment] : []),
                otherCompartment,
              ]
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
              compartmentId: fixture.compartmentInTenancy
                ? otherCompartment.id
                : "ocid1.tenancy.oc1..aaaaanothertenancy",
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
          return Response.json([], { headers: new Headers(observed) });
        default:
          throw new Error("Unexpected OCI request");
      }
    }) satisfies typeof fetch,
  };
  return fixture;
}

/** One replayable synthetic exchange at the private bridge, independent of Pages' dispatcher. */
interface OciLedgerRead {
  step: SetupOciStep;
  compartment: string | null;
  receipt: string;
  outcome: SetupOciOutcome | null;
}

/** Model owner authorization and committed replies at the Pages bridge seam. */
export function setupOciLedger() {
  const { tenancy, region, namespace } = ociFixture.target;
  const authority = "a".repeat(64);
  const windows = new Map<
    string,
    {
      candidate: string;
      window: SetupOciWindow;
      receipts: Map<SetupOciStep, OciLedgerRead>;
    }
  >();
  const activations = new Map<string, SetupOciActivation>();
  let revision: string | null = null;
  let saved: SetupOciLedgerStatus["saved"] = null;
  const fixture = {
    authority,
    bound: true,
    blocked: null as "active-operation" | "unresolved-write" | null,
    claimDelay: 0,
    remainingMs: 9000,
    loseRecord: false,
    loseFinalRecord: false,
    dispatches: [] as SetupOciStep[],
    /** Install one exact owner window in the held ledger. */
    authorize(draft: OciSetupDraft, overrides: Partial<SetupOciWindow> = {}) {
      const window: SetupOciWindow = {
        id: randomUUID(),
        attempt: randomUUID(),
        state: "open",
        intent: draft.intent,
        credentialVersion: draft.credentialVersion,
        expectedRevision: draft.expectedRevision,
        compartment:
          draft.intent === "replace-target" ? null : draft.previousCompartment,
        deadline: new Date(Date.now() + 60_000).toISOString(),
        verifiedAt: null,
        proofExpiresAt: null,
        reads: {},
        ...overrides,
      };
      windows.set(draft.candidate, {
        candidate: draft.candidate,
        window,
        receipts: new Map(),
      });
      return window;
    },
    /** Simulate the separately operated drain and re-attestation procedure. */
    reopen(window: SetupOciWindow) {
      assert.equal(window.state, "verified");
      window.state = "ready";
    },
    /** Give tests the runtime pointer independently of mutable Setup credentials. */
    revision() {
      return revision;
    },
    /** Handle private ledger traffic without access to the submitted credential. */
    fetch: (async (input, init): Promise<Response> => {
      const url = new URL(String(input));
      assert.equal(url.pathname, setupOciVerificationPath);
      assert.equal(init?.method, "POST");
      assert.match(
        new Headers(init.headers).get("authorization") ?? "",
        /^Bearer /,
      );
      assert.equal(typeof init.body, "string");
      const command = JSON.parse(String(init.body));
      assert.equal(String(init.body).includes("PRIVATE KEY"), false);
      if (!fixture.bound)
        return Response.json({ error: "unavailable" }, { status: 503 });
      /** Echo the managed bridge's successful reply envelope. */
      const reply = (result: object) => Response.json({ result });
      if (command.action === "status") {
        return reply({
          authority,
          tenancy: tenancy.id,
          region,
          namespace,
          revision,
          saved,
          window: windows.get(command.candidate)?.window ?? null,
        });
      }
      const entry = [...windows.values()].find(
        ({ window }) =>
          window.id === command.window && window.attempt === command.attempt,
      );
      assert.equal(command.authority, authority);
      if (!entry) return reply({ kind: "unavailable" });
      const { window, receipts, candidate } = entry;
      if (command.action === "claim") {
        const step = command.step as SetupOciStep;
        const prior = receipts.get(step);
        if (prior)
          return reply(
            prior.compartment === command.compartment
              ? {
                  kind: "replayed",
                  receipt: prior.receipt,
                  outcome: prior.outcome,
                }
              : { kind: "unavailable" },
          );
        if (
          window.state !== "open" ||
          [...receipts.values()].some(({ outcome }) => outcome !== "ok") ||
          (step === "search-namespace" &&
            receipts.get("discovery-namespace")?.outcome !== "ok") ||
          (step === "verify-buckets" &&
            receipts.get("verify-namespace")?.outcome !== "ok") ||
          ((step === "search-namespace" || step === "discovery-namespace") &&
            window.intent !== "first-selection" &&
            window.intent !== "replace-target") ||
          (step === "verify-buckets" &&
            window.compartment !== null &&
            window.compartment !== command.compartment)
        ) {
          return reply({ kind: "unavailable" });
        }
        const receipt = randomUUID();
        receipts.set(step, {
          step,
          receipt,
          compartment: command.compartment,
          outcome: null,
        });
        window.reads[step] = null;
        fixture.dispatches.push(step);
        if (fixture.claimDelay)
          await new Promise((resolve) =>
            setTimeout(resolve, fixture.claimDelay),
          );
        return reply({
          kind: "dispatch",
          receipt,
          operation:
            step === "verify-buckets" ? "list-buckets" : "get-namespace",
          deadline: new Date(Date.now() + 9000).toISOString(),
          remainingMs: fixture.remainingMs,
          tenancy: tenancy.id,
          region,
          namespace,
          compartment: command.compartment,
        });
      }
      if (command.action === "seal") {
        if (window.state === "open") window.state = "sealed";
        return reply({ kind: "sealed" });
      }
      if (command.action === "record") {
        const read = [...receipts.values()].find(
          ({ receipt }) => receipt === command.receipt,
        );
        assert.ok(read);
        const outcome = command.outcome as SetupOciOutcome;
        if (outcome === "unknown") {
          assert.equal(command.chargedAt, null);
          assert.equal(command.receiptDigest, null);
        } else {
          assert.match(command.receiptDigest, /^[a-f0-9]{64}$/);
          assert.ok(Number.isFinite(Date.parse(command.chargedAt)));
        }
        read.outcome = outcome;
        window.reads[read.step] = outcome;
        if (outcome !== "ok") window.state = "sealed";
        if (
          outcome === "ok" &&
          read.step === "verify-buckets" &&
          window.state === "open"
        ) {
          window.state = "verified";
          window.compartment = read.compartment;
          window.verifiedAt = new Date().toISOString();
          window.proofExpiresAt = new Date(
            Date.now() + 15 * 60_000,
          ).toISOString();
        }
        if (
          fixture.loseRecord ||
          (fixture.loseFinalRecord && read.step === "verify-buckets")
        ) {
          fixture.loseRecord = false;
          fixture.loseFinalRecord = false;
          throw new Error("Synthetic lost committed response");
        }
        return reply({ kind: "recorded" });
      }
      assert.equal(command.action, "activate");
      const prior = activations.get(candidate);
      if (prior)
        return reply({
          kind:
            JSON.stringify(prior) === JSON.stringify(command)
              ? "activated"
              : "setup-changed",
        });
      if (window.state === "expired")
        return reply({ kind: "proof-unavailable" });
      if (
        command.candidate !== candidate ||
        command.credentialVersion !== window.credentialVersion ||
        command.expectedRevision !== revision ||
        command.previousCandidate !== (saved?.candidate ?? null) ||
        command.compartment !== window.compartment ||
        command.region !== region ||
        command.namespace !== namespace
      ) {
        return reply({ kind: "setup-changed" });
      }
      if (
        (window.state !== "ready" && window.intent !== "saved-target") ||
        !window.verifiedAt ||
        !window.compartment
      )
        return reply({ kind: "drain-required" });
      if (command.previousCompartment !== window.compartment) {
        if (fixture.blocked) return reply({ kind: fixture.blocked });
        revision = window.id;
      }
      window.state = "activated";
      activations.set(candidate, command);
      saved = {
        candidate,
        credentialVersion: window.credentialVersion,
        window: window.id,
        attempt: window.attempt,
        compartment: window.compartment,
        verifiedAt: window.verifiedAt,
      };
      return reply({ kind: "activated" });
    }) satisfies typeof fetch,
  };
  return fixture;
}
