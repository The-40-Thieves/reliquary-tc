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
  const body = parseBody(row.body);
  // `pending` is a commit announced, not one that happened; its `ok` / `error` record is newer.
  if (body === undefined || body.outcome === "pending") return;
  for (const entry of body.paths as unknown[]) {
    if (!isObject(entry)) continue;
    const path = canonicalRecordPath(entry.path);
    if (path === undefined || !wanted.has(path) || found.has(path)) continue;
    // A path named but left as it was (copy_note's source) was read, not written.
    if (entry.before === entry.after) continue;
    found.set(path, entry.after === DIGEST_ABSENT ? null : { ts: row.ts, body });
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Undefined for a row that is not a record: `provenance verify` reports it, attribution does
 *  not guess from it. */
function parseBody(raw: string): ProvenanceBody | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || !Array.isArray(parsed.paths)) return undefined;
  const { verified, unauthenticated, self_reported } = parsed;
  const whole = isObject(verified) && isObject(unauthenticated) && isObject(self_reported);
  return whole ? (parsed as unknown as ProvenanceBody) : undefined;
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
