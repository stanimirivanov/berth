/** Parameterized SQL port; caller supplies bounded autocommit connections, never provider credentials. */
export interface LedgerDatabase {
  /** Executes one atomic owner-installed ledger function. */
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}
/** Immutable identity of one execution; a new invocation must use a fresh owner UUID. */
export interface LedgerClaim {
  readonly operation: string;
  readonly owner: string;
  readonly generation: string;
}
/** Public identifiers and digest only; SQL generates names, marker and four-hour timestamps. */
export interface TrialIntent {
  operation: string;
  compartment: string;
  region: string;
  namespace: string;
  digest: string;
  monitoringLimit: number;
  neonLimit: number;
}
const mutations = [
  "create_bucket",
  "put_object",
  "delete_object",
  "delete_bucket",
] as const;

/** Actions that require a definite result or provider reconciliation. */
export type MutationAction = (typeof mutations)[number];

/** Fixed actions determine their meter; callers cannot label normal work as cleanup. */
export type TrialAction =
  | MutationAction
  | "inspect"
  | "inspect_cleanup"
  | "monitor"
  | "invoke";
/** Stable identity returned by intent creation; complete details remain available through read. */
export interface TrialRecord {
  operation: string;
  compartment: string;
  region: string;
  namespace: string;
  digest: string;
  outcome: "active" | "needs-reconciliation" | "succeeded" | "failed";
  marker: string;
  bucket: string;
  object_name: string;
  started_at: string;
  expires_at: string;
}
/** A duplicate receipt is evidence only, never another dispatch authorization. */
export interface Reservation {
  id: string;
  fresh: boolean;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const mutationActions: ReadonlySet<TrialAction> = new Set(mutations);
const actions: TrialAction[] = [
  ...mutations,
  "inspect",
  "inspect_cleanup",
  "monitor",
  "invoke",
];

/** Only the actions that can mutate provider resources require one-send handling. */
export function isMutationAction(
  action: TrialAction,
): action is MutationAction {
  return mutationActions.has(action);
}

/** PostgreSQL UUIDs in the JSON document use canonical lowercase text. */
export function isLedgerId(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}

/** A PostgreSQL JSON object is a plain record. */
export function isLedgerRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** A scalar SELECT must return one row with its result, including any explicit SQL null. */
export async function ledgerResult(
  db: LedgerDatabase,
  sql: string,
  values: unknown[],
) {
  const { rows } = await db.query(sql, values);
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    !Object.hasOwn(row, "result") ||
    row.result === undefined
  )
    throw Error("Ledger result unavailable");
  return row.result;
}

/** Decode only a claim that identifies the requested operation and owner. */
export function decodeLedgerClaim(
  value: unknown,
  operation: string,
  owner: string,
): LedgerClaim | undefined {
  if (
    !isLedgerRecord(value) ||
    typeof value.operation !== "string" ||
    !uuid.test(value.operation) ||
    typeof value.owner !== "string" ||
    !uuid.test(value.owner) ||
    value.operation !== operation.toLowerCase() ||
    value.owner !== owner.toLowerCase() ||
    typeof value.generation !== "string" ||
    !/^[1-9][0-9]{0,18}$/.test(value.generation) ||
    BigInt(value.generation) > 9223372036854775807n
  )
    return undefined;
  return Object.freeze({
    operation: value.operation,
    owner: value.owner,
    generation: value.generation,
  });
}

/** Project the retained trial identity and window without trusting a cast. */
export function decodeTrialRecord(
  value: unknown,
  operation: string,
): TrialRecord | undefined {
  if (!isLedgerRecord(value)) return undefined;
  const {
    operation: id,
    compartment,
    region,
    namespace,
    digest,
    outcome,
    marker,
    bucket,
    object_name,
    started_at,
    expires_at,
  } = value;
  if (
    typeof id !== "string" ||
    !uuid.test(id) ||
    id !== operation.toLowerCase() ||
    typeof compartment !== "string" ||
    !/^ocid1\.compartment\.oc1\.\.[A-Za-z0-9]{1,128}$/.test(compartment) ||
    typeof region !== "string" ||
    !/^[a-z]{2}-[a-z]+-[1-9]$/.test(region) ||
    typeof namespace !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(namespace) ||
    typeof digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    (outcome !== "active" &&
      outcome !== "needs-reconciliation" &&
      outcome !== "succeeded" &&
      outcome !== "failed") ||
    typeof marker !== "string" ||
    !uuid.test(marker) ||
    typeof bucket !== "string" ||
    !/^berth-[a-f0-9]{32}$/.test(bucket) ||
    object_name !== "trial.bin" ||
    typeof started_at !== "string" ||
    !Number.isFinite(Date.parse(started_at)) ||
    typeof expires_at !== "string" ||
    !Number.isFinite(Date.parse(expires_at))
  )
    return undefined;
  return {
    ...value,
    operation: id,
    compartment,
    region,
    namespace,
    digest,
    outcome,
    marker,
    bucket,
    object_name,
    started_at,
    expires_at,
  };
}

/** Read-only attempts can carry across claim generations. */
interface AttemptRecord {
  id: string;
  action: TrialAction;
  outcome: "open" | "succeeded" | "failed";
}

/** A durable request is reconciliation evidence and cannot grant dispatch. */
interface RequestRecord {
  id: string;
  attempt: string;
  mutation: boolean;
  outcome: "unresolved" | "succeeded" | "rejected";
}

/** Fenced journal whose decoder validates the request-to-attempt relationship. */
export interface LedgerJournal {
  trial: Record<string, unknown>;
  attempts: AttemptRecord[];
  requests: RequestRecord[];
}

/** Both journal tables encode generation as a JSON number, unlike claim results. */
function journalIdentity(
  value: unknown,
  claim: LedgerClaim,
): value is Record<string, unknown> & { id: string } {
  return (
    isLedgerRecord(value) &&
    typeof value.id === "string" &&
    uuid.test(value.id) &&
    value.operation === claim.operation &&
    typeof value.generation === "number" &&
    Number.isSafeInteger(value.generation) &&
    value.generation > 0 &&
    BigInt(value.generation) <= BigInt(claim.generation)
  );
}

/** Validate the fields used for settlement and check that each request joins its attempt. */
function decodeJournal(
  value: unknown,
  claim: LedgerClaim,
): LedgerJournal | undefined {
  if (
    !isLedgerRecord(value) ||
    !isLedgerRecord(value.trial) ||
    value.trial.operation !== claim.operation ||
    !Array.isArray(value.attempts) ||
    !Array.isArray(value.requests)
  )
    return undefined;
  const attempts: Map<string, AttemptRecord> = new Map();
  for (const item of value.attempts as unknown[]) {
    if (!journalIdentity(item, claim) || attempts.has(item.id))
      return undefined;
    const { id, outcome } = item;
    const action = actions.find((candidate) => candidate === item.action);
    if (
      !action ||
      (outcome !== "open" && outcome !== "succeeded" && outcome !== "failed")
    )
      return undefined;
    attempts.set(id, { ...item, id, action, outcome });
  }
  const requests: Map<string, RequestRecord> = new Map();
  for (const item of value.requests as unknown[]) {
    if (!journalIdentity(item, claim) || requests.has(item.id))
      return undefined;
    const { id, attempt, mutation, outcome } = item;
    const action =
      typeof attempt === "string" ? attempts.get(attempt)?.action : undefined;
    if (
      typeof attempt !== "string" ||
      !action ||
      mutation !== isMutationAction(action) ||
      (outcome !== "unresolved" &&
        outcome !== "succeeded" &&
        outcome !== "rejected")
    )
      return undefined;
    requests.set(id, { ...item, id, attempt, mutation, outcome });
  }
  return {
    trial: value.trial,
    attempts: [...attempts.values()],
    requests: [...requests.values()],
  };
}

/** A missing or malformed acknowledgement is also an uncertain outcome. */
function ledgerError() {
  return Error("Ledger rejected or outcome uncertain; reconcile without retry");
}

/**
 * Thin ledger boundary. No cloud calls, DDL, retries, counter refunds or implicit
 * reacquisition. A failed response may have committed; reconcile stable IDs.
 * Lease fencing protects SQL, not an already dispatched external request.
 */
export function makeLedger(db: LedgerDatabase) {
  /** Discard all database/provider details; uncertainty must never trigger blind retry. */
  async function call(sql: string, values: unknown[]) {
    try {
      return await ledgerResult(db, sql, values);
    } catch {
      throw ledgerError();
    }
  }

  /** Captured claim fields are passed with every guarded operation. */
  const identity = (c: LedgerClaim) => [c.operation, c.owner, c.generation];
  /** Fixed control commands share the authoritative SQL fence. */
  const control = async (
    c: LedgerClaim,
    op: "read" | "end" | "finish" | "renew" | "release",
    id: string | null = null,
    outcome: string | null = null,
  ) => {
    const result = await call(
      "SELECT berth_ledger.control($1,$2,$3,$4,$5,$6) AS result",
      [...identity(c), op, id, outcome],
    );
    if (op !== "read" && result !== null) throw ledgerError();
    return result;
  };
  return {
    /** Idempotent matching intent creation; a different active trial is rejected. */
    start: async (i: TrialIntent) => {
      const result = await call(
        "SELECT berth_ledger.start_trial($1,$2,$3,$4,$5,$6,$7) AS result",
        [
          i.operation,
          i.compartment,
          i.region,
          i.namespace,
          i.digest,
          i.monitoringLimit,
          i.neonLimit,
        ],
      );
      const trial = decodeTrialRecord(result, i.operation);
      if (!trial) throw ledgerError();
      return trial;
    },
    /** Explicit claim; repeating an active owner observes the claim without extending it. */
    claim: async (operation: string, owner: string, ttl = 30) => {
      const result = await call(
        "SELECT berth_ledger.claim($1,$2,$3) AS result",
        [operation, owner, ttl],
      );
      const claim = decodeLedgerClaim(result, operation, owner);
      if (!claim) throw ledgerError();
      return claim;
    },
    /** Charges one of three action attempts even if the caller crashes before dispatch. */
    begin: async (c: LedgerClaim, id: string, action: TrialAction) => {
      const result = await call(
        "SELECT berth_ledger.begin_attempt($1,$2,$3,$4,$5) AS result",
        [...identity(c), id, action],
      );
      if (result !== id.toLowerCase() || !uuid.test(result))
        throw ledgerError();
      return result;
    },
    /** Charges one underlying request before dispatch; unknown delivery remains unresolved and spent. */
    reserve: async (
      c: LedgerClaim,
      attempt: string,
      id: string,
    ): Promise<Reservation> => {
      const result = await call(
        "SELECT berth_ledger.reserve($1,$2,$3,$4,$5) AS result",
        [...identity(c), attempt, id],
      );
      if (
        !isLedgerRecord(result) ||
        typeof result.id !== "string" ||
        result.id !== id.toLowerCase() ||
        !uuid.test(result.id) ||
        typeof result.fresh !== "boolean"
      )
        throw ledgerError();
      return { id: result.id, fresh: result.fresh };
    },
    /** Only definite responses or independently established reconciliation may settle a request. */
    settle: (
      c: LedgerClaim,
      id: string,
      outcome: "succeeded" | "rejected",
      basis:
        | "provider-response"
        | "reconciled-provider"
        | "read-only-interruption"
        | "not-dispatched",
    ) =>
      call("SELECT berth_ledger.settle($1,$2,$3,$4,$5,$6) AS result", [
        ...identity(c),
        id,
        outcome,
        basis,
      ]),
    /** Complete an attempt only after all its dispatches have definite outcomes. */
    end: (c: LedgerClaim, id: string, outcome: "succeeded" | "failed") =>
      control(c, "end", id, outcome),
    /** Unresolved trials retain the single-active slot even after lease expiry. */
    finish: (
      c: LedgerClaim,
      outcome: "succeeded" | "failed" | "needs-reconciliation",
    ) => control(c, "finish", null, outcome),
    /** Read bounded durable evidence under the current generation. */
    read: async (c: LedgerClaim) => {
      const journal = decodeJournal(await control(c, "read"), c);
      if (!journal) throw ledgerError();
      return journal;
    },
    /** Renew only a still-valid execution; never resurrect an expired generation. */
    renew: (c: LedgerClaim) => control(c, "renew"),
    /** Release ownership without clearing attempts, reservations or unknown mutations. */
    release: (c: LedgerClaim) => control(c, "release"),
  };
}
