CREATE TABLE IF NOT EXISTS berth_setup_oci_candidate (
  candidate TEXT PRIMARY KEY NOT NULL,
  credential_version TEXT NOT NULL,
  intent TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  previous_revision TEXT,
  previous_candidate TEXT,
  previous_target TEXT,
  tenancy TEXT NOT NULL,
  region TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS berth_setup_oci_result (
  candidate TEXT NOT NULL,
  window TEXT NOT NULL,
  attempt TEXT NOT NULL,
  step TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (candidate, window, attempt, step)
) STRICT;
