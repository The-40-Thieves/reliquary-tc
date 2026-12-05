-- Explicit administrative reviewer designations, separate from OAuth consent.
-- These records do not authorize reads, decisions, or note writes.
CREATE TABLE reviewer_designations (
  id            TEXT PRIMARY KEY,
  operator_sub  TEXT NOT NULL,
  grant_id      TEXT NOT NULL,
  read_grant_id TEXT NOT NULL,
  caller_sub    TEXT NOT NULL,
  client_id     TEXT NOT NULL,
  vault         TEXT NOT NULL,
  operation     TEXT NOT NULL CHECK (operation = 'write_note'),
  created_at    INTEGER NOT NULL,
  revoked_at    INTEGER,
  CHECK (read_grant_id <> grant_id)
);

CREATE UNIQUE INDEX idx_reviewer_designations_active
  ON reviewer_designations (operator_sub, grant_id, vault, operation)
  WHERE revoked_at IS NULL;
