CREATE TABLE IF NOT EXISTS berth_setup_draft (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  stage TEXT NOT NULL CHECK (stage = 'started')
) STRICT;
