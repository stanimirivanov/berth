CREATE TABLE IF NOT EXISTS berth_setup_neon_credential (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  ciphertext TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS berth_setup_neon_target (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  branch_name TEXT NOT NULL
) STRICT;
