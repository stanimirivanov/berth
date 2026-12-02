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

/** Read and publish revisions through the same authoritative managed ledger. */
export function setupTargetActivation(
  db: SetupProviderDatabase,
  env: SetupTargetBindings,
  provider: SetupTargetProvider,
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

  /** Send only the provider slot and opaque revisions on the private bridge. */
  async function send(method: "GET" | "PUT", payload?: object) {
    if (!configured) throw new SetupTargetUnavailable();
    const url = new URL(setupTargetPath, site);
    if (method === "GET") url.searchParams.set("provider", provider);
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
      return (await boundedJson(response.body, signal, 512)) as Record<
        string,
        unknown
      > | null;
    } catch {
      throw new SetupTargetUnavailable();
    }
  }

  let authority: string | undefined;

  return {
    /** Resolve the active version before returning any saved target or opening a key. */
    async current() {
      const binding = await db
        .prepare(
          "SELECT authority FROM berth_setup_target_authority WHERE slot = 1",
        )
        .first<{ authority: string }>();
      if (!configured) {
        if (!binding && origin === undefined && token === undefined)
          return null;
        throw new SetupTargetUnavailable();
      }
      if (binding && !binding.authority.startsWith(`${origin}/`))
        throw new SetupTargetUnavailable();
      const value = await send("GET");
      if (
        !isSetupTargetAuthority(value?.authority) ||
        (value.revision !== null && !isSetupTargetRevision(value.revision))
      ) {
        throw new SetupTargetUnavailable();
      }
      const verified = `${origin}/${value.authority}`;
      if (binding) {
        if (binding.authority !== verified) throw new SetupTargetUnavailable();
      } else {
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
      }
      authority = value.authority;
      return value.revision;
    },
    /** Stage the verified configuration first so a lost publication response can be recovered. */
    async activate(
      previous: string | null,
      draft: string,
      ciphertext: string,
      target: object,
    ) {
      if (!configured || !authority) throw new SetupTargetUnavailable();
      const revision = crypto.randomUUID();
      const staged = await db
        .prepare(`
          INSERT INTO berth_setup_target_revision (provider, revision, authority, target, ciphertext)
          SELECT ?, ?, ?, ?, ?
          WHERE EXISTS (
              SELECT 1 FROM berth_setup_target_draft
              WHERE provider = ? AND draft = ? AND previous IS ? AND ciphertext = ?
            )
        `)
        .bind(
          provider,
          revision,
          `${origin}/${authority}`,
          JSON.stringify(target),
          ciphertext,
          provider,
          draft,
          previous,
          ciphertext,
        )
        .run();
      if (!staged.success) throw new SetupTargetUnavailable();
      if (staged.meta.changes !== 1) return "setup-changed";

      const result = await send("PUT", {
        provider,
        previous,
        revision,
        authority,
      });
      if (!isSetupTargetActivationKind(result?.kind))
        throw new SetupTargetUnavailable();
      if (result.kind !== "activated") {
        await db
          .prepare(
            "DELETE FROM berth_setup_target_revision WHERE provider = ? AND revision = ?",
          )
          .bind(provider, revision)
          .run();
      }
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
    /** Read the precise prepared key only while its base revision remains current. */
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
    async read<T>(revision: string, decode: (value: unknown) => T | undefined) {
      const value = await db
        .prepare(`
        SELECT ciphertext, target AS saved, authority FROM berth_setup_target_revision
        WHERE provider = ? AND revision = ?
      `)
        .bind(provider, revision)
        .first<{ ciphertext: string; saved: string; authority: string }>();
      if (!authority || !value || value.authority !== `${origin}/${authority}`)
        throw new SetupTargetUnavailable();
      const target = decode(JSON.parse(value.saved));
      if (!target) throw new SetupTargetUnavailable();
      return { ...value, target };
    },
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
