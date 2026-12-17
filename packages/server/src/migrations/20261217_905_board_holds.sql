-- Coordination board writes held for a human decision (the board's approval gate). One row per
-- envelope hash, the reference the board hands the sender. A decision is single-use: the retry it
-- answers consumes it. Lifecycle stays in the row (held, decided by whom, consumed), so the row is
-- its own audit record.
CREATE TABLE board_holds (
  ref         TEXT PRIMARY KEY CHECK (ref GLOB 'sha256:*' AND length(ref) = 71),
  board       TEXT NOT NULL,
  sender      TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  held_at     INTEGER NOT NULL CHECK (held_at >= 0),
  decision    TEXT CHECK (decision IN ('allow', 'deny')),
  decided_at  INTEGER,
  decided_by  TEXT,
  consumed_at INTEGER,
  CHECK ((decision IS NULL) = (decided_at IS NULL)),
  CHECK ((decision IS NULL) = (decided_by IS NULL)),
  CHECK (consumed_at IS NULL OR decision IS NOT NULL)
);

CREATE INDEX idx_board_holds_held_at ON board_holds (held_at);
