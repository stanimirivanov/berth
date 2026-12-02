CREATE TABLE IF NOT EXISTS berth_setup_oci_credential (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  ciphertext TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS berth_setup_oci_target (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  target TEXT NOT NULL
) STRICT;
