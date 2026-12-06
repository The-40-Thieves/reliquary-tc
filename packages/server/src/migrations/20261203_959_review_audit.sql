-- Minimal review history in the authority store. Not a record of authorization.
CREATE TABLE review_audit (
  id             INTEGER PRIMARY KEY,
  audit_id       TEXT NOT NULL CHECK (length(audit_id) BETWEEN 1 AND 128),
  designation_id TEXT NOT NULL CHECK (length(designation_id) BETWEEN 1 AND 128),
  event          TEXT NOT NULL CHECK (event IN (
    'requested', 'approved', 'declined', 'cancelled', 'expired', 'invalidated',
    'execution_started', 'execution_completed', 'execution_failed', 'execution_uncertain'
  )),
  at             INTEGER NOT NULL CHECK (at >= 0)
);

CREATE INDEX idx_review_audit_retention ON review_audit (at);
CREATE INDEX idx_review_audit_history ON review_audit (audit_id, id);
