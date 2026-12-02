CREATE TABLE IF NOT EXISTS berth_setup_target_authority (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  authority TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS berth_setup_target_draft (
  provider TEXT PRIMARY KEY CHECK (provider IN ('neon', 'oci')),
  draft TEXT NOT NULL,
  previous TEXT,
  ciphertext TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS berth_setup_target_revision (
  provider TEXT NOT NULL CHECK (provider IN ('neon', 'oci')),
  revision TEXT NOT NULL,
  authority TEXT NOT NULL,
  target TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  PRIMARY KEY (provider, revision)
) STRICT;
