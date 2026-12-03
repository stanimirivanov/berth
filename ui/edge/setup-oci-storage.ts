import {
  isSetupOciIntent,
  type SetupOciAttempt,
  type SetupOciIntent,
} from "../../contracts/setup-oci-verification.js";
import { type OciTarget, ociTarget } from "../contracts/setup-oci.js";
import type { SetupProviderDatabase } from "./setup-provider-storage.js";

/** A single read of the ciphertext revision and exact saved target. */
interface OciSnapshot {
  ciphertext: string | null;
  saved: string | null;
  target: OciTarget | null;
}

/** Preserve the stored revision so verification cannot race a newer write. */
export async function readOciSetup(
  db: SetupProviderDatabase,
): Promise<OciSnapshot> {
  const row = await db
    .prepare(`
    SELECT ciphertext, target AS saved
    FROM (SELECT 1 AS slot) LEFT JOIN berth_setup_oci_credential USING (slot)
    LEFT JOIN berth_setup_oci_target USING (slot)
  `)
    .first<{ ciphertext: string | null; saved: string | null }>();
  if (!row) {
    throw new Error("Missing OCI Setup state");
  }
  const { ciphertext, saved } = row;
  if (saved === null) {
    return { ciphertext, saved, target: null };
  }
  const target = ociTarget(JSON.parse(saved));
  if (!target) {
    throw new Error("Invalid saved OCI target");
  }
  return { ciphertext, saved, target };
}

/** One immutable encrypted draft, bound to the exact preceding saved state. */
export interface SetupOciCandidate {
  candidate: string;
  credentialVersion: string;
  intent: SetupOciIntent;
  ciphertext: string;
  previousRevision: string | null;
  previousCandidate: string | null;
  previousTarget: OciTarget | null;
  tenancy: string;
  region: string;
}

/** An untrusted D1 row whose target snapshot needs decoding. */
type CandidateRow = Omit<SetupOciCandidate, "previousTarget"> & {
  previousTarget: string | null;
};

/** Read the requested draft or restore the most recently prepared draft. */
export async function readOciCandidate(
  db: SetupProviderDatabase,
  candidate?: string,
): Promise<SetupOciCandidate | null> {
  const row = await db
    .prepare(`
    SELECT candidate, credential_version AS credentialVersion, intent, ciphertext,
      previous_revision AS previousRevision, previous_candidate AS previousCandidate,
      previous_target AS previousTarget, tenancy, region
    FROM berth_setup_oci_candidate WHERE (? IS NULL OR candidate = ?)
    ORDER BY rowid DESC LIMIT 1
  `)
    .bind(candidate ?? null, candidate ?? null)
    .first<CandidateRow>();
  if (!row) return null;
  const previousTarget =
    row.previousTarget === null
      ? null
      : ociTarget(JSON.parse(row.previousTarget));
  if (previousTarget === undefined || !isSetupOciIntent(row.intent))
    throw new Error("Invalid OCI draft");
  return { ...row, previousTarget };
}

/** Create a new candidate ID each time custody or the intended target changes. */
export async function saveOciCandidate(
  db: SetupProviderDatabase,
  draft: SetupOciCandidate,
) {
  const saved = await db
    .prepare(`
    INSERT INTO berth_setup_oci_candidate (
      candidate, credential_version, intent, ciphertext, previous_revision,
      previous_candidate, previous_target, tenancy, region
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
    .bind(
      draft.candidate,
      draft.credentialVersion,
      draft.intent,
      draft.ciphertext,
      draft.previousRevision,
      draft.previousCandidate,
      draft.previousTarget && JSON.stringify(draft.previousTarget),
      draft.tenancy,
      draft.region,
    )
    .run();
  if (!saved.success || saved.meta.changes !== 1)
    throw new Error("Could not save OCI draft");
}

/** D1 holds UI results and staged target names. PostgreSQL decides whether their corresponding sends succeeded. */
export function ociAttemptStorage(
  db: SetupProviderDatabase,
  draft: SetupOciCandidate,
  { window, attempt }: Omit<SetupOciAttempt, "authority">,
) {
  /** Retrieve the exact result tied to the requested attempt. */
  async function read(step: string): Promise<unknown> {
    const row = await db
      .prepare(`
      SELECT value FROM berth_setup_oci_result
      WHERE candidate = ? AND window = ? AND attempt = ? AND step = ?
    `)
      .bind(draft.candidate, window, attempt, step)
      .first<{ value: string }>();
    return row && JSON.parse(row.value);
  }

  return {
    read,
    /** Make repeated writes compare against the original immutable step data. */
    async write(step: string, value: object) {
      const row = JSON.stringify(value);
      const saved = await db
        .prepare(`
        INSERT INTO berth_setup_oci_result (candidate, window, attempt, step, value)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `)
        .bind(draft.candidate, window, attempt, step, row)
        .run();
      if (!saved.success)
        throw new Error("Could not save OCI verification result");
      return (
        saved.meta.changes === 1 || JSON.stringify(await read(step)) === row
      );
    },
    /** Make a target snapshot available to the existing readiness path before publication. */
    async stageTarget(authority: string, target: OciTarget) {
      const raw = JSON.stringify(target);
      const inserted = await db
        .prepare(`
        INSERT INTO berth_setup_target_revision (provider, revision, authority, target, ciphertext)
        VALUES ('oci', ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `)
        .bind(window, authority, raw, draft.ciphertext)
        .run();
      if (!inserted.success) throw new Error("Could not stage OCI revision");
      if (inserted.meta.changes === 1) return true;
      return Boolean(
        await db
          .prepare(`
        SELECT 1 FROM berth_setup_target_revision
        WHERE provider = 'oci' AND revision = ? AND authority = ? AND target = ? AND ciphertext = ?
      `)
          .bind(window, authority, raw, draft.ciphertext)
          .first(),
      );
    },
  };
}

/** Load an existing target revision without editing legacy custody or draft records. */
export async function readOciLegacyRevision(
  db: SetupProviderDatabase,
  authority: string,
  revision: string,
): Promise<OciSnapshot> {
  const row = await db
    .prepare(`
    SELECT ciphertext, target AS saved FROM berth_setup_target_revision
    WHERE provider = 'oci' AND revision = ? AND authority = ?
  `)
    .bind(revision, authority)
    .first<{ ciphertext: string; saved: string }>();
  const target = row && ociTarget(JSON.parse(row.saved));
  if (!row || !target) throw new Error("Missing saved OCI revision");
  return { ...row, target };
}
