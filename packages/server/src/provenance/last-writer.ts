// The newest write record naming each of a SET of paths, in ONE bounded newest-first pass over a
// vault's chain. queryNoteProvenance answers for one path per pass; asking it once per orphan
// would scan the chain once per orphan. Moves are not followed: a move names its destination, so
// it is itself that path's last write. The caller filters `paths` for read first; nothing about a
// path outside that set is returned.
import type { Database } from "../db/types";
import type { ScanSteps } from "../util/scan-steps";
import { normalizeVaultPath } from "../vault/paths";
import { DIGEST_ABSENT, type ProvenanceBody } from "./types";

export interface LastWrite {
  ts: number;
  body: ProvenanceBody;
}

export interface LastWrites {
  /** Keyed by canonical path. `null`: the newest record removed the path (a delete or a move
   *  away), so whatever is on disk now was not written through the server. */
  found: Map<string, LastWrite | null>;
  /** The row budget ran out first: a path missing from `found` may have an older record. */
  scanTruncated: boolean;
}

const SEQ_SPAN = 256;

/** The spelling records are matched on (the same one queryNoteProvenance uses). */
export function canonicalRecordPath(p: unknown): string | undefined {
  if (typeof p !== "string") return undefined;
  try {
    return normalizeVaultPath(p).normalize("NFC");
  } catch {
    return undefined;
  }
}

function noteRow(
  row: { ts: number; body: string },
  wanted: ReadonlySet<string>,
  found: LastWrites["found"],
): void {
  let body: ProvenanceBody;
  try {
    body = JSON.parse(row.body) as ProvenanceBody;
  } catch {
    return; // a tampered row: `provenance verify` reports it, attribution does not guess
  }
  // `pending` is a commit announced, not one that happened; its `ok` / `error` record is newer.
  if (!Array.isArray(body.paths) || body.outcome === "pending") return;
  for (const entry of body.paths) {
    const path = canonicalRecordPath(entry?.path);
    if (path === undefined || !wanted.has(path) || found.has(path)) continue;
    found.set(path, entry.after === DIGEST_ABSENT ? null : { ts: row.ts, body });
  }
}

/** One step per SEQ_SPAN rows, so drainYielding hands the event loop back on a long chain. */
export function* lastWritesSteps(
  db: Database,
  opts: { vaultId: string; paths: Iterable<string>; maxScanRows: number },
): ScanSteps<LastWrites> {
  const wanted = new Set<string>();
  for (const p of opts.paths) {
    const c = canonicalRecordPath(p);
    if (c !== undefined) wanted.add(c);
  }
  const found: LastWrites["found"] = new Map();
  const bounds = db
    .prepare("SELECT MIN(seq) AS lo, MAX(seq) AS hi FROM write_provenance WHERE vault_id = ?")
    .get(opts.vaultId) as { lo: number | null; hi: number | null };
  if (wanted.size === 0 || bounds.lo === null || bounds.hi === null)
    return { found, scanTruncated: false };
  const stmt = db.prepare(
    "SELECT ts, body FROM write_provenance WHERE vault_id = ? AND seq >= ? AND seq < ? ORDER BY seq DESC",
  );
  let below = bounds.hi + 1;
  let examined = 0;
  while (below > bounds.lo && found.size < wanted.size) {
    if (examined >= opts.maxScanRows) return { found, scanTruncated: true };
    const lo = Math.max(bounds.lo, below - SEQ_SPAN, below - (opts.maxScanRows - examined));
    examined += below - lo;
    for (const row of stmt.all(opts.vaultId, lo, below) as Array<{ ts: number; body: string }>)
      noteRow(row, wanted, found);
    below = lo;
    yield;
  }
  return { found, scanTruncated: false };
}
