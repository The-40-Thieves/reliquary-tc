// find_orphans include_first_seen: the per-caller first-seen ledger (orphan_first_seen, migration
// 20261208_001). It answers "which of these orphans are new to me" without the caller sending an
// earlier result back.
//
// Three rules hold it together:
//   - A ledger belongs to one vault, one caller and one query, and only that caller's own call
//     reads it. The caller is the principal the server observed; one with no identity gets a
//     warning and no ledger, because every such credential would share one.
//   - Only paths of the current scan are stored, reported or counted. The scan already holds the
//     caller's read ACL, so a note it cannot read today is in no field and no total, whatever an
//     earlier, wider grant recorded.
//   - Rows are bounded: a call drops the rows of its ledger it no longer finds, each caller keeps
//     a fixed number of ledgers per vault, and a ledger nobody runs ages out.
import { createHash } from "node:crypto";
import { z } from "zod";
import { inWriteTransaction } from "../../db/txn";
import type { Database } from "../../db/types";

/** Ledgers one caller keeps per vault. A scan under a query past this many drops the ledger that
 *  caller has gone longest without running. */
export const MAX_LEDGERS_PER_CALLER = 16;

/** A ledger nobody has run for this long is removed by the next tracked call on its vault. */
export const LEDGER_TTL_MS = 180 * 86_400_000;

const NO_IDENTITY =
  "first-seen tracking left out: it needs an identified caller, and this credential names none.";

/** Spread into find_orphans' input. */
export const firstSeenInput = {
  include_first_seen: z
    .boolean()
    .default(false)
    .describe(
      "Record when you first saw each orphan and add `first_seen` (path, first_seen_at, new) for the page, `new_total` over the whole result, `new_since` and `run_at`. Without new_since, new means first seen by this scan. The record is yours alone, per query.",
    ),
  new_since: z
    .string()
    .datetime({ offset: true })
    .optional()
    .describe(
      "Turns include_first_seen on and marks orphans first seen after this time as new. Pass the run_at of an earlier answer to repeat its comparison.",
    ),
};

/** Whether a call asked for first-seen tracking: new_since alone turns it on. */
export function wantsFirstSeen(input: {
  include_first_seen: boolean;
  new_since?: string | undefined;
}): boolean {
  return input.include_first_seen || input.new_since !== undefined;
}

/** Spread into find_orphans' output. Every key is absent unless tracking was asked for. */
export const firstSeenShape = {
  /** One row per orphan on the returned page. */
  first_seen: z
    .array(z.object({ path: z.string(), first_seen_at: z.string(), new: z.boolean() }))
    .optional(),
  /** Orphans of the whole result first seen after `new_since`. */
  new_total: z.number().int().optional(),
  /** What `new` was measured against; null when this caller has no earlier scan of this query. */
  new_since: z.string().nullable().optional(),
  /** When this call recorded what it saw. */
  run_at: z.string().optional(),
  first_seen_warning: z.string().optional(),
};

type FirstSeenOut = { [K in keyof typeof firstSeenShape]?: z.infer<(typeof firstSeenShape)[K]> };

/** The arguments that decide which notes are orphans. Two calls share a ledger only when these match. */
export interface OrphanQuery {
  folder?: string | undefined;
  require_no_outgoing: boolean;
  exclude?: string[] | undefined;
  ignore_link_sources?: string[] | undefined;
}

export interface FirstSeenRequest {
  vaultId: string;
  /** CallerContext.caller: the principal the server observed. */
  caller: string | null;
  now: number;
  query: OrphanQuery;
  /** The explicit comparison point (ISO 8601), which wins over the one a cursor carries. */
  newSince?: string | undefined;
  cursor?: string | undefined;
}

/** What one tracked call learned: `seen` maps each path of the current scan to its first sighting. */
export interface FirstSeenLedger {
  /** Orphans first seen after this (ms epoch) are new; 0 when there is nothing to compare to. */
  threshold: number;
  runAt: number;
  seen: ReadonlyMap<string, number>;
}

interface Partition {
  vaultId: string;
  caller: string;
  queryKey: string;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Code-unit order, never the locale's: the query key must be the same on every machine. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function queryKeyOf(q: OrphanQuery): string {
  const shape = [
    q.folder ?? "",
    q.require_no_outgoing,
    [...(q.exclude ?? [])].sort(byCodeUnit),
    [...(q.ignore_link_sources ?? [])].sort(byCodeUnit),
  ];
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 32);
}

/** The comparison point a next_cursor of a tracked call carries after its offset ("100@1764547200000"),
 *  so a later page marks `new` exactly as the first page did. */
function cursorThreshold(cursor: string | undefined): number | undefined {
  const m = /@(\d{1,15})$/.exec(cursor ?? "");
  return m ? Number(m[1]) : undefined;
}

/** find_orphans' next_cursor for a tracked call: the offset cursor plus the comparison point. */
export function firstSeenCursor(next: string | null, ledger: FirstSeenLedger): string | null {
  return next === null ? null : `${next}@${ledger.threshold}`;
}

/**
 * Record `scanned` (the caller's ACL-filtered scan, before any previous_orphans filter) in the
 * caller's ledger for this query and return it. Undefined for a caller with no identity: nothing
 * is read and nothing is written.
 */
export function recordFirstSeen(
  db: Database,
  req: FirstSeenRequest,
  scanned: readonly string[],
): FirstSeenLedger | undefined {
  if (req.caller === null) return undefined;
  const part = { vaultId: req.vaultId, caller: req.caller, queryKey: queryKeyOf(req.query) };
  // The write lock comes first: a deferred BEGIN that reads and then writes fails outright with
  // SQLITE_BUSY_SNAPSHOT when another connection commits in between.
  return inWriteTransaction(db, "orphan_first_seen", () => {
    const previous = previousRunAt(db, part);
    // Strictly after the last run, so a clock that stepped back cannot hide a new orphan.
    const runAt = Math.max(req.now, previous + 1);
    upsertScan(db, part, scanned, runAt);
    prune(db, part, runAt);
    const pinned = req.newSince === undefined ? undefined : Date.parse(req.newSince);
    return {
      threshold: pinned ?? cursorThreshold(req.cursor) ?? previous,
      runAt,
      seen: readLedger(db, part),
    };
  });
}

function previousRunAt(db: Database, p: Partition): number {
  const row = db
    .prepare(
      "SELECT MAX(last_seen_at) AS at FROM orphan_first_seen WHERE vault_id = ? AND caller = ? AND query_key = ?",
    )
    .get(p.vaultId, p.caller, p.queryKey) as { at: number | null } | undefined;
  return row?.at ?? 0;
}

function upsertScan(db: Database, p: Partition, scanned: readonly string[], runAt: number): void {
  const upsert = db.prepare(
    `INSERT INTO orphan_first_seen (vault_id, caller, query_key, path, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(vault_id, caller, query_key, path) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
  );
  for (const path of scanned) upsert.run(p.vaultId, p.caller, p.queryKey, path, runAt, runAt);
}

/** The three bounds, in order: rows this scan no longer found, ledgers of the vault nobody has run
 *  for LEDGER_TTL_MS, and this caller's ledgers past MAX_LEDGERS_PER_CALLER (least recent first). */
function prune(db: Database, p: Partition, runAt: number): void {
  db.prepare(
    "DELETE FROM orphan_first_seen WHERE vault_id = ? AND caller = ? AND query_key = ? AND last_seen_at < ?",
  ).run(p.vaultId, p.caller, p.queryKey, runAt);
  db.prepare("DELETE FROM orphan_first_seen WHERE vault_id = ? AND last_seen_at < ?").run(
    p.vaultId,
    runAt - LEDGER_TTL_MS,
  );
  db.prepare(
    `DELETE FROM orphan_first_seen WHERE vault_id = ? AND caller = ? AND query_key IN (
       SELECT query_key FROM orphan_first_seen WHERE vault_id = ? AND caller = ?
       GROUP BY query_key ORDER BY MAX(last_seen_at) DESC LIMIT -1 OFFSET ?)`,
  ).run(p.vaultId, p.caller, p.vaultId, p.caller, MAX_LEDGERS_PER_CALLER);
}

function readLedger(db: Database, p: Partition): Map<string, number> {
  const rows = db
    .prepare(
      "SELECT path, first_seen_at FROM orphan_first_seen WHERE vault_id = ? AND caller = ? AND query_key = ?",
    )
    .all(p.vaultId, p.caller, p.queryKey) as Array<{ path: string; first_seen_at: number }>;
  return new Map(rows.map((r) => [r.path, r.first_seen_at]));
}

/** The first-seen fields of the answer. `orphans` is the whole result and `page` the returned
 *  slice of it, both already limited to what the caller may read. */
export function firstSeenOutput(
  ledger: FirstSeenLedger | undefined,
  orphans: readonly string[],
  page: readonly string[],
): FirstSeenOut {
  if (!ledger) return { first_seen_warning: NO_IDENTITY };
  const firstSeen = (path: string): number => ledger.seen.get(path) ?? ledger.runAt;
  const isNew = (path: string): boolean => firstSeen(path) > ledger.threshold;
  return {
    first_seen: page.map((path) => ({
      path,
      first_seen_at: iso(firstSeen(path)),
      new: isNew(path),
    })),
    new_total: orphans.filter(isNew).length,
    new_since: ledger.threshold > 0 ? iso(ledger.threshold) : null,
    run_at: iso(ledger.runAt),
  };
}
