import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  invalidTrialAdmission,
  isTrialAdmissionRequest,
  readTrialAdmission,
  readTrialObject,
  type TrialAdmissionRequest,
  type TrialPreviewToken,
} from "./admission-request.ts";
import type { makeLedger } from "./ledger.ts";
import {
  functionsAssessment,
  preflight,
  proposal,
  type TrialConfiguration,
  trialWindow,
  validateConfiguration,
} from "./preflight.ts";

/** Private admission ports; no SDK, execution dispatch or credentials appear in responses. */
export interface TrialApiOptions {
  /** Optional owner-prepared identity for the metered live preview contract. */
  operation?: string;
  /** Only owner-prepared live admission may opt into the one-trial exception. */
  preparedWindow?: { operation: string; startedAt: number; expiresAt: number };
  /** Server-owned exact target when a continuation keeps the original bucket name. */
  preparedBucket?: string;
  /** Bind prepared live previews to the reviewed credential identity and window. */
  binding?: string;
  token: string;
  previewKey: string;
  configuration: TrialConfiguration;
  /** Inject clock for deterministic expiry tests; production uses Date.now. */
  now?: () => number;
  /** Current owner aggregate evidence loaded server-side; never accepted in HTTP bodies. */
  headroom: () => Promise<unknown>;
  /** Bounded read-only credential/target validation; false or rejection must never permit creation. */
  verifyCredentials: () => Promise<boolean>;
  ledger: Pick<ReturnType<typeof makeLedger>, "start">;
  /** Read-only durable projection; never fetches provider data or gates on creation headroom. */
  readUsage?: (operation: string) => Promise<Record<string, unknown>>;
  /** Must durably/idempotently admit only existing owned operations, without headroom gating. */
  admitCleanup: (
    operation: string,
  ) => Promise<{ operation: string; status: "cleanup-requested" }>;
}
const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Constant-length digest comparison also bounds token processing before authentication. */
function equal(a: string, b: string) {
  return timingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest(),
  );
}

/**
 * Fixed private POST API: signed read-only preview, atomic ledger submission and
 * owned cleanup admission plus read-only usage history. No cloud executor is
 * invoked here. Deploy over TLS only.
 */
export function makeTrialApi(options: TrialApiOptions) {
  const c = Object.freeze({ ...options.configuration });
  validateConfiguration(c);
  if (
    (options.operation !== undefined && !uuid.test(options.operation)) ||
    (options.preparedWindow !== undefined &&
      options.preparedWindow.operation !== options.operation) ||
    (options.preparedBucket !== undefined &&
      (!options.preparedWindow ||
        !/^berth-[0-9a-f]{32}$/.test(options.preparedBucket))) ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(options.token) ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(options.previewKey)
  )
    throw Error("Invalid admission credentials");
  const token = options.token,
    key = options.previewKey,
    clock = options.now ?? Date.now;
  const configurationHash = createHash("sha256")
    .update(
      JSON.stringify([
        proposal(c, "configuration", options.preparedBucket),
        options.binding ?? "",
        options.preparedWindow ?? null,
      ]),
    )
    .digest("hex");
  const sign = (payload: string) =>
    createHmac("sha256", key).update(payload).digest("base64url");
  /** Explicit output allowlists and no-store headers prevent credentials/provider details escaping. */
  const reply = (body: unknown, status = 200) =>
    Response.json(body, {
      status,
      headers: {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });

  /** Preview is a signed immutable proposal, persisted atomically only on accepted submission. */
  function decode({ payload, signature }: TrialPreviewToken, now: number) {
    if (!equal(sign(payload), signature)) throw Error();
    const p = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
      operation: string;
      issued: number;
      configurationHash: string;
    };
    if (
      !uuid.test(p.operation) ||
      (options.operation !== undefined && p.operation !== options.operation) ||
      p.configurationHash !== configurationHash ||
      !Number.isFinite(p.issued) ||
      p.issued > now ||
      now - p.issued >= 300000
    )
      throw Error();
    return p.operation;
  }

  return {
    /** Authentication precedes body parsing or any port call; all failures have fixed diagnostics. */
    async fetch(input: Request | TrialAdmissionRequest): Promise<Response> {
      const bodyChecked = isTrialAdmissionRequest(input);
      const request = bodyChecked ? input.request : input;
      const url = new URL(request.url);
      if (
        request.method !== "POST" ||
        url.search ||
        !["/preview", "/submit", "/cleanup", "/usage"].includes(url.pathname)
      )
        return reply({ error: "not-found" }, 404);
      const authorization = request.headers.get("authorization") ?? "";
      if (
        authorization.length > 256 ||
        !equal(authorization, `Bearer ${token}`)
      )
        return reply({ error: "unauthorized" }, 401);
      let submission: TrialPreviewToken | undefined;
      let operation: string | undefined;
      const expiresAt = options.preparedWindow?.expiresAt ?? Infinity;
      try {
        if (url.pathname === "/preview" || url.pathname === "/submit") {
          const admission = bodyChecked
            ? input
            : await readTrialAdmission(input, expiresAt, clock);
          const now = clock();
          if (
            request.signal.aborted ||
            !Number.isFinite(now) ||
            now >= expiresAt
          )
            throw Error();
          if (admission.path === "/submit") {
            submission = admission.preview;
            operation = decode(submission, now);
          }
        } else {
          const body = await readTrialObject(request, expiresAt, clock);
          const keys = Object.keys(body);
          if (
            request.signal.aborted ||
            keys.length !== 1 ||
            keys[0] !== "operation" ||
            typeof body.operation !== "string" ||
            !uuid.test(body.operation)
          )
            throw Error();
          operation = body.operation;
        }
      } catch {
        return invalidTrialAdmission();
      }
      try {
        if (url.pathname === "/usage") {
          if (!operation || !options.readUsage) throw Error();
          const report = await options.readUsage(operation);
          if (report.operation !== operation) throw Error();
          const {
            coverage,
            providerHardCap,
            threshold,
            uploadedAt,
            closedAt,
            evidence,
            history,
            warnings,
          } = report;
          return reply({
            operation,
            coverage,
            providerHardCap,
            threshold,
            uploadedAt,
            closedAt,
            evidence,
            history,
            warnings,
          });
        }
        if (url.pathname === "/cleanup") {
          if (!operation) throw Error();
          const result = await options.admitCleanup(operation);
          if (
            result.operation !== operation ||
            result.status !== "cleanup-requested"
          )
            throw Error();
          return reply({ operation, status: "cleanup-requested" }, 202);
        }
        const evidence = await options.headroom();
        const reasons = preflight(c, evidence, clock(), options.preparedWindow);
        if (reasons.length)
          return reply(
            {
              error: "creation-blocked",
              reasons,
              coverage: "partial-owner-attested",
              hardSpendingCap: false,
            },
            409,
          );
        if (!(await options.verifyCredentials()))
          return reply({ error: "credentials-unverified" }, 403);
        const acceptedAt = clock();
        if (preflight(c, evidence, acceptedAt, options.preparedWindow).length)
          return reply(
            {
              error: "creation-blocked",
              coverage: "partial-owner-attested",
              hardSpendingCap: false,
            },
            409,
          );
        if (submission !== undefined) {
          try {
            operation = decode(submission, acceptedAt);
          } catch {
            return invalidTrialAdmission();
          }
        }
        if (url.pathname === "/preview") {
          const id = options.operation ?? randomUUID(),
            payload = Buffer.from(
              JSON.stringify({
                operation: id,
                issued: acceptedAt,
                configurationHash,
              }),
            ).toString("base64url");
          return reply({
            preview: `${payload}.${sign(payload)}`,
            previewExpiresAt: new Date(acceptedAt + 300000).toISOString(),
            proposal: proposal(c, id, options.preparedBucket),
            feasibility: functionsAssessment(evidence),
            coverage: "partial-owner-attested",
            hardSpendingCap: false,
          });
        }
        if (!operation) throw Error();
        const exact = proposal(c, operation, options.preparedBucket);
        const record = await options.ledger.start({
          operation,
          ...c,
          digest: exact.object.sha256,
        });
        if (
          record.operation !== operation ||
          record.compartment !== c.compartment ||
          record.namespace !== c.namespace ||
          record.region !== c.region ||
          record.digest !== exact.object.sha256 ||
          record.bucket !== exact.bucket.name ||
          record.object_name !== "trial.bin" ||
          !["active", "needs-reconciliation", "succeeded", "failed"].includes(
            record.outcome,
          )
        )
          throw Error();
        return reply(
          {
            operation,
            status: record.outcome,
            feasibility: functionsAssessment(evidence),
            ...trialWindow(record.started_at, record.expires_at),
          },
          202,
        );
      } catch {
        return reply(
          {
            error:
              url.pathname === "/usage"
                ? "usage-unavailable"
                : "admission-uncertain-reconcile-operation",
            operation,
          },
          503,
        );
      }
    },
  };
}
