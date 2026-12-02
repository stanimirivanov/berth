import { type NeonTarget, neonResource } from "../contracts/setup-neon.js";
import type { SetupProviderDatabase } from "./setup-provider-storage.js";

/** Credentials and target identities observed together for conditional writes. */
interface NeonSnapshot {
  ciphertext: string | null;
  target: NeonTarget | null;
}

/** Read the credential and target together so a write can compare the same revision. */
export async function readNeonSetup(
  db: SetupProviderDatabase,
): Promise<NeonSnapshot> {
  const row = await db
    .prepare(`
    SELECT ciphertext, project_id, project_name, branch_id, branch_name
    FROM (SELECT 1 AS slot) LEFT JOIN berth_setup_neon_credential USING (slot)
    LEFT JOIN berth_setup_neon_target USING (slot)
  `)
    .first<{
      ciphertext: string | null;
      project_id: string | null;
      project_name: string | null;
      branch_id: string | null;
      branch_name: string | null;
    }>();
  if (!row) throw new Error("Missing Neon Setup state");
  const { project_id, project_name, branch_id, branch_name, ciphertext } = row;
  if (project_id === null) return { ciphertext, target: null };
  const project = neonResource({ id: project_id, name: project_name });
  const branch = neonResource({ id: branch_id, name: branch_name });
  if (!project || !branch) throw new Error("Invalid saved Neon target");
  return { ciphertext, target: { project, branch } };
}

/** Replace a credential only while the verified snapshot is still current. */
export async function saveNeonCredential(
  db: SetupProviderDatabase,
  prior: NeonSnapshot,
  ciphertext: string,
) {
  const result = await db
    .prepare(`
    INSERT INTO berth_setup_neon_credential (slot, ciphertext)
    SELECT 1, ?
    WHERE (SELECT ciphertext FROM berth_setup_neon_credential WHERE slot = 1) IS ?
      AND (SELECT project_id FROM berth_setup_neon_target WHERE slot = 1) IS ?
      AND (SELECT branch_id FROM berth_setup_neon_target WHERE slot = 1) IS ?
    ON CONFLICT(slot) DO UPDATE SET ciphertext = excluded.ciphertext
  `)
    .bind(
      ciphertext,
      prior.ciphertext,
      prior.target?.project.id ?? null,
      prior.target?.branch.id ?? null,
    )
    .run();
  if (!result.success) throw new Error("Could not save Neon credential");
  return result.meta.changes === 1;
}

/** Save the first target only if its verified credential is still current. */
export async function saveNeonTarget(
  db: SetupProviderDatabase,
  ciphertext: string,
  target: NeonTarget,
) {
  const result = await db
    .prepare(`
    INSERT INTO berth_setup_neon_target (slot, project_id, project_name, branch_id, branch_name)
    SELECT 1, ?, ?, ?, ?
    WHERE (SELECT ciphertext FROM berth_setup_neon_credential WHERE slot = 1) = ?
    ON CONFLICT(slot) DO NOTHING
  `)
    .bind(
      target.project.id,
      target.project.name,
      target.branch.id,
      target.branch.name,
      ciphertext,
    )
    .run();
  if (!result.success) throw new Error("Could not save Neon target");
  return result.meta.changes === 1;
}

/** Retain verified names while the selected identities and the encrypted key stay current. */
export async function refreshNeonTarget(
  db: SetupProviderDatabase,
  prior: NeonTarget,
  ciphertext: string,
  verified: NeonTarget,
) {
  if (
    prior.project.name === verified.project.name &&
    prior.branch.name === verified.branch.name
  )
    return;
  const result = await db
    .prepare(`
      UPDATE berth_setup_neon_target SET project_name = ?, branch_name = ?
      WHERE slot = 1 AND project_id = ? AND branch_id = ?
        AND project_name = ? AND branch_name = ?
        AND (SELECT ciphertext FROM berth_setup_neon_credential WHERE slot = 1) = ?
    `)
    .bind(
      verified.project.name,
      verified.branch.name,
      prior.project.id,
      prior.branch.id,
      prior.project.name,
      prior.branch.name,
      ciphertext,
    )
    .run();
  if (!result.success)
    throw new Error("Could not refresh the Neon target label");
}
