import {
  isSetupRuntimeStatus,
  type SetupRuntimeEvidence,
  setupRuntimeReadinessPath,
} from "../../contracts/setup-readiness.js";
import {
  isSetupTargetActivationKind,
  isSetupTargetAuthority,
  isSetupTargetRevision,
  type SetupTargetProvider,
  setupTargetPath,
} from "../../contracts/setup-target.js";
import {
  boundedJson,
  discardBody,
  fetchUntilAborted,
} from "../../src/http/bounded-json.js";
import type { SetupProviderDatabase } from "./setup-provider-storage.js";

/** Private server-to-server access to the ledger that publishes target changes. */
export interface SetupTargetBindings {
  BERTH_SETUP_TARGET_ORIGIN?: string;
  BERTH_SETUP_TARGET_TOKEN?: string;
}

/** Report an unavailable ledger without returning its credentials or diagnostics. */
export class SetupTargetUnavailable extends Error {}

/** Compare the submitted identities without relying on mutable display names. */
export function matchesSetupTargetIdentity(
  current: Record<string, string> | null,
  expected: unknown,
) {
  if (!current) return expected === undefined;
  if (!expected || typeof expected !== "object" || Array.isArray(expected))
    return false;
  const identity = expected as Record<string, unknown>;
  const entries = Object.entries(current);
  return (
    Object.keys(identity).length === entries.length &&
    entries.every(([name, value]) => identity[name] === value)
  );
}

/** Send opaque revisions and verified coordinates over the pinned managed origin. */
export function setupTargetTransport(
  env: SetupTargetBindings,
  signal: AbortSignal,
  upstream: typeof fetch,
) {
  const origin = env.BERTH_SETUP_TARGET_ORIGIN;
  const token = env.BERTH_SETUP_TARGET_TOKEN;
  const site = origin === undefined ? null : URL.parse(origin);
  const configured =
    site?.protocol === "https:" &&
    site.origin === origin &&
    site.port === "" &&
    /^[a-z0-9-]+\.compute\.[a-z0-9.-]+\.neon\.tech$/.test(site.hostname) &&
    typeof token === "string" &&
    /^[A-Za-z0-9_-]{32,128}$/.test(token);

  return {
    configured,
    origin,
    /** Complete the bounded private response before exposing any decision to Pages. */
    async send(path: string, method: "GET" | "PUT" | "POST", payload?: object) {
      if (!configured) {
        throw new SetupTargetUnavailable();
      }
      const url = URL.parse(path, site);
      if (url?.origin !== site.origin) {
        throw new SetupTargetUnavailable();
      }
      try {
        const response = await fetchUntilAborted(signal, () =>
          upstream(url, {
            method,
            headers: {
              accept: "application/json",
              authorization: `Bearer ${token}`,
              ...(payload && { "content-type": "application/json" }),
            },
            ...(payload && { body: JSON.stringify(payload) }),
            signal,
            cache: "no-store",
            redirect: "error",
          }),
        );
        if (
          !response.ok ||
          !/^application\/json(?:\s*;|$)/i.test(
            response.headers.get("content-type") ?? "",
          )
        ) {
          discardBody(response.body);
          throw new SetupTargetUnavailable();
        }
        const body = await boundedJson(response.body, signal, 4096);
        if (!body || typeof body !== "object" || Array.isArray(body))
          throw new SetupTargetUnavailable();
        return body as Record<string, unknown>;
      } catch {
        throw new SetupTargetUnavailable();
      }
    },
  };
}

/** Read the stored authority and reject a changed origin before sending its credential. */
export async function readSetupTargetPin(
  db: SetupProviderDatabase,
  origin: string | undefined,
) {
  const pin = await db
    .prepare(
      "SELECT authority FROM berth_setup_target_authority WHERE slot = 1",
    )
    .first<{ authority: string }>();
  if (pin && (!origin || !pin.authority.startsWith(`${origin}/`))) {
    throw new SetupTargetUnavailable();
  }
  return pin;
}

/** Pin the first verified managed authority and refuse later origin or identity changes. */
export async function pinSetupTargetAuthority(
  db: SetupProviderDatabase,
  origin: string | undefined,
  authority: string,
) {
  if (!origin) throw new SetupTargetUnavailable();
  const verified = `${origin}/${authority}`;
  const pinned = await readSetupTargetPin(db, origin);
  if (pinned) {
    if (pinned.authority !== verified) throw new SetupTargetUnavailable();
    return verified;
  }
  const saved = await db
    .prepare(`
      INSERT INTO berth_setup_target_authority (slot, authority) VALUES (1, ?)
      ON CONFLICT(slot) DO UPDATE SET authority = excluded.authority
      WHERE berth_setup_target_authority.authority = excluded.authority
    `)
    .bind(verified)
    .run();
  if (!saved.success || saved.meta.changes !== 1)
    throw new SetupTargetUnavailable();
  return verified;
}

/** Read and publish revisions through the same authoritative managed ledger. */
export function setupTargetActivation<T>(
  db: SetupProviderDatabase,
  env: SetupTargetBindings,
  provider: SetupTargetProvider,
  signal: AbortSignal,
  upstream: typeof fetch,
  targets: {
    decode: (value: unknown) => T | undefined;
    identity: (target: T) => Record<string, string>;
  },
) {
  const transport = setupTargetTransport(env, signal, upstream);
  const { origin, configured } = transport;

  /** Select the fixed target or runtime-confirmation endpoint. */
  function send(method: "GET" | "PUT" | "POST", payload?: object) {
    return transport.send(
      method === "GET"
        ? `${setupTargetPath}?provider=${provider}`
        : method === "POST"
          ? setupRuntimeReadinessPath
          : setupTargetPath,
      method,
      payload,
    );
  }

  let authority: string | undefined;

  /** Remove just the draft used for a completed selection. */
  async function retireDraft(draft: string) {
    const deleted = await db
      .prepare(
        "DELETE FROM berth_setup_target_draft WHERE provider = ? AND draft = ?",
      )
      .bind(provider, draft)
      .run();
    if (!deleted.success) throw new SetupTargetUnavailable();
  }

  return {
    /** Resolve the active version before returning any saved target or opening a key. */
    async current() {
      const binding = await readSetupTargetPin(db, origin);
      if (!configured) {
        if (
          !binding &&
          origin === undefined &&
          env.BERTH_SETUP_TARGET_TOKEN === undefined
        )
          return null;
        throw new SetupTargetUnavailable();
      }
      const value = await send("GET");
      if (
        !isSetupTargetAuthority(value?.authority) ||
        (value.revision !== null && !isSetupTargetRevision(value.revision))
      ) {
        throw new SetupTargetUnavailable();
      }
      if (binding) {
        if (binding.authority !== `${origin}/${value.authority}`)
          throw new SetupTargetUnavailable();
      } else {
        await pinSetupTargetAuthority(db, origin, value.authority);
      }
      authority = value.authority;
      return value.revision;
    },
    /** Confirm exact provider evidence against the same coordinator used for activation. */
    async confirmRuntime(evidence: Omit<SetupRuntimeEvidence, "authority">) {
      if (!authority) {
        throw new SetupTargetUnavailable();
      }
      const value = await send("POST", { ...evidence, authority });
      if (!isSetupRuntimeStatus(value?.status)) {
        throw new SetupTargetUnavailable();
      }
      return value.status;
    },
    /** Stage the verified configuration first so a lost publication response can be recovered. */
    async activate(
      previous: string | null,
      draft: string,
      ciphertext: string,
      target: T,
    ) {
      if (!configured || !authority) throw new SetupTargetUnavailable();
      const verifiedAuthority = `${origin}/${authority}`;
      const staged = await db
        .prepare(`
          INSERT INTO berth_setup_target_revision (provider, revision, authority, target, ciphertext)
          SELECT ?, ?, ?, ?, ?
          WHERE EXISTS (
              SELECT 1 FROM berth_setup_target_draft
              WHERE provider = ? AND draft = ? AND previous IS ? AND ciphertext = ?
            )
          ON CONFLICT (provider, revision) DO NOTHING
        `)
        .bind(
          provider,
          draft,
          verifiedAuthority,
          JSON.stringify(target),
          ciphertext,
          provider,
          draft,
          previous,
          ciphertext,
        )
        .run();
      if (!staged.success) throw new SetupTargetUnavailable();
      if (staged.meta.changes !== 1) {
        const pending = await db
          .prepare(`
            SELECT revision.target FROM berth_setup_target_revision AS revision
            JOIN berth_setup_target_draft AS draft
              ON draft.provider = revision.provider AND draft.draft = revision.revision
            WHERE revision.provider = ? AND revision.revision = ? AND revision.authority = ?
              AND draft.previous IS ? AND draft.ciphertext = ? AND revision.ciphertext = ?
          `)
          .bind(
            provider,
            draft,
            verifiedAuthority,
            previous,
            ciphertext,
            ciphertext,
          )
          .first<{ target: string }>();
        const verified = pending && targets.decode(JSON.parse(pending.target));
        if (
          !verified ||
          !matchesSetupTargetIdentity(
            targets.identity(target),
            targets.identity(verified),
          )
        )
          return "setup-changed";
      }

      const result = await send("PUT", {
        provider,
        previous,
        revision: draft,
        authority,
      });
      if (!isSetupTargetActivationKind(result?.kind))
        throw new SetupTargetUnavailable();
      // Another request for the same staged revision may still publish it after a blocker clears.
      if (result.kind === "activated") await retireDraft(draft);
      return result.kind;
    },
    /** Store the candidate key independently from its current target and key. */
    async prepare(previous: string | null, ciphertext: string) {
      const draft = crypto.randomUUID();
      const result = await db
        .prepare(`
          INSERT INTO berth_setup_target_draft (provider, draft, previous, ciphertext)
          VALUES (?, ?, ?, ?)
          ON CONFLICT (provider) DO UPDATE SET
            draft = excluded.draft, previous = excluded.previous, ciphertext = excluded.ciphertext
        `)
        .bind(provider, draft, previous, ciphertext)
        .run();
      if (!result.success || result.meta.changes !== 1)
        throw new SetupTargetUnavailable();
      return draft;
    },
    /** Read the prepared key for the observed predecessor revision. */
    async draft(draft: string, previous: string | null) {
      const value = await db
        .prepare(`
        SELECT ciphertext FROM berth_setup_target_draft
        WHERE provider = ? AND draft = ? AND previous IS ?
      `)
        .bind(provider, draft, previous)
        .first<{ ciphertext: string }>();
      return value?.ciphertext;
    },
    /** Load the already staged D1 snapshot selected by the ledger. */
    async read(revision: string) {
      const value = await db
        .prepare(`
        SELECT revision.ciphertext, revision.target AS saved, revision.authority, draft.draft
        FROM berth_setup_target_revision AS revision
        LEFT JOIN berth_setup_target_draft AS draft
          ON draft.provider = revision.provider AND draft.draft = revision.revision
        WHERE revision.provider = ? AND revision.revision = ?
      `)
        .bind(provider, revision)
        .first<{
          ciphertext: string;
          saved: string;
          authority: string;
          draft: string | null;
        }>();
      if (!authority || !value || value.authority !== `${origin}/${authority}`)
        throw new SetupTargetUnavailable();
      const target = targets.decode(JSON.parse(value.saved));
      if (!target) throw new SetupTargetUnavailable();
      if (value.draft) await retireDraft(value.draft);
      return { ciphertext: value.ciphertext, saved: value.saved, target };
    },
    retireDraft,
    /** Update only metadata or verified key material for the selected identity. */
    async refresh(
      revision: string,
      prior: { ciphertext: string; saved: string },
      ciphertext: string,
      target: object,
    ) {
      const result = await db
        .prepare(`
        UPDATE berth_setup_target_revision SET ciphertext = ?, target = ?
        WHERE provider = ? AND revision = ? AND ciphertext = ? AND target = ?
      `)
        .bind(
          ciphertext,
          JSON.stringify(target),
          provider,
          revision,
          prior.ciphertext,
          prior.saved,
        )
        .run();
      if (!result.success) throw new SetupTargetUnavailable();
      return result.meta.changes === 1;
    },
  };
}
