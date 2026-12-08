-- 20261208_001_orphan_first_seen.sql
-- GH #1333: find_orphans' per-caller first-seen ledger (include_first_seen). One row says when
-- one caller first saw one note as an orphan, under one query, so a later call can say which
-- orphans are new to that caller without the caller sending its earlier result back.
--
-- A ledger belongs to (vault_id, caller, query_key) and is never read for anyone else:
--   caller     the principal the server observed (CallerContext.caller), never a name the client
--              declared. A caller with no identity gets no ledger at all.
--   query_key  a hash of the arguments that decide WHICH notes are orphans (folder,
--              require_no_outgoing, exclude, ignore_link_sources). A narrower query must not make
--              a wider one forget what it saw, so each keeps its own rows.
--
-- first_seen_at and last_seen_at are ms epoch. A call rewrites last_seen_at on every row it still
-- finds and deletes the rows of its ledger it no longer finds (the note got a link, was deleted or
-- renamed, or the caller can no longer read it), so a ledger never holds more rows than its last
-- scan returned. last_seen_at also ages out ledgers nobody runs any more; the index serves that
-- sweep. See tools/m1/orphans-first-seen.ts for the bounds.
CREATE TABLE IF NOT EXISTS orphan_first_seen (
  vault_id      TEXT NOT NULL,
  caller        TEXT NOT NULL,
  query_key     TEXT NOT NULL,
  path          TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  PRIMARY KEY (vault_id, caller, query_key, path)
);
CREATE INDEX IF NOT EXISTS idx_orphan_first_seen_last_seen
  ON orphan_first_seen (vault_id, last_seen_at);
