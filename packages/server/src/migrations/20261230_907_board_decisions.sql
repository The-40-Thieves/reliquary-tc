-- The record of decisions on held board writes: one row per decision, kept after the decision was
-- used, after the write was held again, and after the hold itself was dropped. board_holds keeps
-- only the state the next retry needs. Append-only: a row is never deleted, and only `used_at` is
-- filled in, once, when a retry uses the decision. `how` is where it was made: the `board` command
-- or the review page.
CREATE TABLE board_decisions (
  id         INTEGER PRIMARY KEY,
  ref        TEXT NOT NULL,
  board      TEXT NOT NULL,
  sender     TEXT NOT NULL,
  kind       TEXT NOT NULL,
  decision   TEXT NOT NULL CHECK (decision IN ('allow', 'deny')),
  decided_by TEXT NOT NULL,
  how        TEXT NOT NULL CHECK (how IN ('cli', 'browser')),
  decided_at INTEGER NOT NULL,
  used_at    INTEGER
);

CREATE INDEX idx_board_decisions_ref ON board_decisions (ref, decided_at);

-- The decisions board_holds still has. The command recorded 'cli' as the operator until now, and
-- the review page an account's id, so `how` follows from it.
INSERT INTO board_decisions (ref, board, sender, kind, decision, decided_by, how, decided_at, used_at)
SELECT ref, board, sender, kind, decision, decided_by,
       CASE decided_by WHEN 'cli' THEN 'cli' ELSE 'browser' END, decided_at, consumed_at
FROM board_holds WHERE decision IS NOT NULL ORDER BY decided_at, ref;

CREATE TRIGGER board_decisions_keep_rows BEFORE DELETE ON board_decisions
BEGIN SELECT RAISE(ABORT, 'board_decisions is append-only'); END;

CREATE TRIGGER board_decisions_keep_values BEFORE UPDATE ON board_decisions
WHEN OLD.used_at IS NOT NULL OR NEW.used_at IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.ref IS NOT OLD.ref OR NEW.board IS NOT OLD.board
  OR NEW.sender IS NOT OLD.sender OR NEW.kind IS NOT OLD.kind
  OR NEW.decision IS NOT OLD.decision OR NEW.decided_by IS NOT OLD.decided_by
  OR NEW.how IS NOT OLD.how OR NEW.decided_at IS NOT OLD.decided_at
BEGIN SELECT RAISE(ABORT, 'board_decisions is append-only'); END;
