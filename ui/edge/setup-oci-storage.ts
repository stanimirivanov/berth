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

/** Replace the OCI credential only while the exact verification snapshot is current. */
export async function saveOciCredential(
  db: SetupProviderDatabase,
  prior: OciSnapshot,
  ciphertext: string,
) {
  const result = await db
    .prepare(`
    INSERT INTO berth_setup_oci_credential (slot, ciphertext)
    SELECT 1, ?
    WHERE (SELECT ciphertext FROM berth_setup_oci_credential WHERE slot = 1) IS ?
      AND (SELECT target FROM berth_setup_oci_target WHERE slot = 1) IS ?
    ON CONFLICT(slot) DO UPDATE SET ciphertext = excluded.ciphertext
  `)
    .bind(ciphertext, prior.ciphertext, prior.saved)
    .run();
  if (!result.success) {
    throw new Error("Could not save OCI credential");
  }
  return result.meta.changes === 1;
}

/** Save the first verified target only while its credential is still current. */
export async function saveOciTarget(
  db: SetupProviderDatabase,
  ciphertext: string,
  target: OciTarget,
) {
  const result = await db
    .prepare(`
    INSERT INTO berth_setup_oci_target (slot, target)
    SELECT 1, ?
    WHERE (SELECT ciphertext FROM berth_setup_oci_credential WHERE slot = 1) = ?
    ON CONFLICT(slot) DO NOTHING
  `)
    .bind(JSON.stringify(target), ciphertext)
    .run();
  if (!result.success) {
    throw new Error("Could not save OCI target");
  }
  return result.meta.changes === 1;
}

/** Retain updated OCI labels while the verified scope and its key stay current. */
export async function refreshOciTarget(
  db: SetupProviderDatabase,
  prior: OciSnapshot,
  ciphertext: string,
  target: OciTarget,
) {
  const saved = JSON.stringify(target);
  if (prior.saved === saved) return;
  const result = await db
    .prepare(`
      UPDATE berth_setup_oci_target SET target = ? WHERE slot = 1 AND target = ?
        AND (SELECT ciphertext FROM berth_setup_oci_credential WHERE slot = 1) = ?
    `)
    .bind(saved, prior.saved, ciphertext)
    .run();
  if (!result.success)
    throw new Error("Could not refresh the OCI target label");
}
