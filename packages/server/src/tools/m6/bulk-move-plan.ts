// bulk_move_notes' PLAN: every note a batch of moves rewrites, proven and scanned, before anything
// moves. Split out of bulk-tools.ts so that file stays under the line ceiling; see planMoves.
import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import {
  err,
  ReliquaryTcError,
  type VaultMemoryDefenseConfig,
} from "@the-40-thieves/reliquary-tc-shared";
import type { MetricsRecorder } from "../../metrics/registry";
import { enforceMemoryDefenseOnNoteWrite } from "../../util/memory-defense";
import type { ImmutableRewriteSkips } from "../../vault/acl-path";
import { probeByExistingEntry } from "../../vault/case-sensitivity";
import { buildVaultIndex, resolveTarget, type VaultIndex } from "../../vault/links";
import { type PlannedRewrite, plannedRewrite, RewriteScan } from "../../vault/move-plan";
import { noteExists, readFileChecked, statNote } from "../../vault/notes-io";
import {
  contentHash,
  resolveVaultPath,
  resolveVaultPathChecked,
  walkVault,
} from "../../vault/paths";
import { noteWriteOrigin, preflightNoteWrite } from "../../vault/write-gate";

const isMarkdown = (p: string): boolean => /\.md$/i.test(p);

/** Whether a scanned file's own links are rewritten: a note's are, and so are those of a file that
 *  becomes one. A canvas is JSON whatever it is moved to, so its text is kept. */
const linksRewritten = (from: string, to: string | undefined): boolean =>
  isMarkdown(from) ||
  (to !== undefined && isMarkdown(to) && !from.toLowerCase().endsWith(".canvas"));

const foldPath = (p: string): string => p.normalize("NFC").toLowerCase();

/** `rel` as the disk names it: its stored case, and the real folder behind a configured alias. The
 *  part of a path that does not exist yet stays as given. */
export const diskPath = (root: string, rel: string): string =>
  resolveVaultPathChecked(root, rel).aclRel;

/** readNote for a source: refuses bytes that are not UTF-8, because the move writes the source back as
 *  text, which would replace them. Every plan reads its sources through this, not only the first check:
 *  the file can be replaced at any point until it is removed. */
function readSource(abs: string): { raw: string; hash: string } {
  const bytes = readFileChecked(abs);
  if (!isUtf8(bytes))
    throw err.invalidInput(
      "source is not UTF-8 text, so moving it as a note would change its bytes; use move_attachment for an attachment",
    );
  const raw = bytes.toString("utf8");
  return { raw, hash: contentHash(raw) };
}

/** Reads a source under the name the caller gave, which refuses a symlink, and returns the name the
 *  vault walk lists it by. */
export function plannedSource(root: string, fromRel: string, toRel: string): string {
  readSource(resolveVaultPath(root, fromRel));
  const source = diskPath(root, fromRel);
  if (source === diskPath(root, toRel))
    throw err.invalidInput("from and to name the same file on this disk", { path: fromRel });
  return source;
}

const parentOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** `path` (a diskPath) with the part whose case the disk ignores folded. The existing folders keep
 *  their stored names; what follows is judged by the deepest one, whose rule a folder made in it
 *  inherits. A folder whose rule cannot be read counts as folding: refusing a move is recoverable. */
function caseKey(root: string, path: string): string {
  let dir = parentOf(path);
  while (dir !== "" && !noteExists(resolveVaultPath(root, dir)).exists) dir = parentOf(dir);
  const abs = dir === "" ? root : resolveVaultPath(root, dir);
  return probeByExistingEntry(abs) === false ? path : dir + foldPath(path.slice(dir.length));
}

/** A key per disk path that is equal exactly when two paths are one file. The disk is asked only
 *  about paths that differ by nothing but case. */
function fileKeys(root: string, paths: readonly string[]): (path: string) => string {
  const spellings = new Map<string, Set<string>>();
  for (const p of paths) {
    const folded = foldPath(p);
    spellings.set(folded, (spellings.get(folded) ?? new Set()).add(p));
  }
  const keys = new Map<string, string>();
  for (const group of spellings.values())
    for (const p of group) keys.set(p, group.size > 1 ? caseKey(root, p) : p);
  return (p) => keys.get(p) ?? p;
}

/** In-batch hazards the per-row pass cannot see: a destination claimed by two moves (the 2nd clobbers
 *  the 1st, whose source is already gone: permanent loss) and chained moves (a destination that is
 *  also a source), which corrupt order-dependently. Refuses the offending rows, so dry_run and the
 *  real run share outcomes (the all-or-nothing contract). */
export function refuseCollidingRows(root: string, rows: MoveRow[]): void {
  const live = rows.flatMap((row, i) =>
    row.ok && row.fromRel && row.toRel && row.toDisk
      ? [{ row, i, from: row.fromRel, to: row.toDisk }]
      : [],
  );
  const key = fileKeys(
    root,
    live.flatMap((m) => [m.from, m.to]),
  );
  const destinations = new Set(live.map((m) => key(m.to)));
  const sourceRows = new Map<string, number[]>();
  for (const m of live) {
    const from = key(m.from);
    sourceRows.set(from, [...(sourceRows.get(from) ?? []), m.i]);
  }
  const claimed = new Set<string>();
  for (const { row, i, from, to } of live) {
    // Two rows naming one source leave the destination ambiguous, so both are refused (the note
    // moves nowhere), and each names the other.
    const other = sourceRows.get(key(from))?.find((j) => j !== i);
    let reason: string | null = null;
    if (other !== undefined) reason = `source is also claimed by row ${other + 1} of this batch`;
    else if (sourceRows.has(key(to)))
      reason = "destination is also a source of another move in this batch (chained move)";
    else if (destinations.has(key(from)))
      reason = "source is also a destination of another move in this batch (chained move)";
    else if (claimed.has(key(to)))
      reason = "destination already claimed by another move in this batch";
    if (reason === null) {
      claimed.add(key(to));
      continue;
    }
    row.ok = false;
    row.error = err.invalidInput(reason, { from: row.fromRel, to: row.toRel }).toJSON();
  }
}

/** Refuses each row whose destination appeared after the rows were validated, and drops it from
 *  `moveMap`. True when there was one, so the rest are planned again. */
export function refuseTakenDestinations(
  root: string,
  rows: readonly MoveRow[],
  moveMap: Map<string, string>,
  overwriting: ReadonlySet<string>,
): boolean {
  let taken = false;
  for (const r of rows) {
    if (!r.ok || !r.toRel || overwriting.has(r.toRel)) continue;
    // statNote, not the noteExists the rows were validated with: this is a second look at the disk.
    if (statNote(resolveVaultPath(root, r.toRel)) === null) continue;
    taken = true;
    r.ok = false;
    r.error = err
      .noteExists("destination already exists; set overwrite", { path: r.toRel })
      .toJSON();
    if (r.fromRel) moveMap.delete(r.fromRel);
  }
  return taken;
}

/** Every path the plan resolves links against, listed as the vault is NOW (a re-plan must see a note
 *  added since the last one). `notes` are the visible notes, whose links are rewritten. When a move
 *  takes or makes a file that is not a note, `listed` holds the other visible files too: a link to
 *  one that stays must not be taken for a link to the one that moves. */
function vaultPaths(root: string, moveMap: ReadonlyMap<string, string>) {
  const onlyNotes = [...moveMap].every(([from, to]) => isMarkdown(from) && isMarkdown(to));
  const listed = walkVault(root, onlyNotes ? { extensions: [".md"] } : {}).map((e) => e.relPath);
  return { listed, notes: onlyNotes ? listed : listed.filter(isMarkdown) };
}

function basenameNoExt(p: string): string {
  const b = p.includes("/") ? p.slice(p.lastIndexOf("/") + 1) : p;
  return b.replace(/\.md$/i, "");
}

/** The link text a moved note should be referenced by: bare basename when unique
 *  in the post-move index, else the full extension-less path (Obsidian shortest-link). */
function newTargetFor(toRel: string, postIndex: VaultIndex): string {
  const base = basenameNoExt(toRel);
  const unique = (postIndex.byBasename.get(base.toLowerCase()) ?? []).length === 1;
  return unique ? base : toRel.replace(/\.md$/i, "");
}

/** One moved note as planned: where it comes from, the hash of the bytes the plan read, and the
 *  content that lands at the destination (its own links already repointed, memoryDefense-scanned). */
export interface PlannedMove {
  fromRel: string;
  toRel: string;
  fromAbs: string;
  toAbs: string;
  hash: string;
  /** The text `hash` is of. readSource proved it UTF-8, so its bytes are the file's own: what the
   *  source removal compares against. */
  raw: string;
  content: string;
}

export interface MovesPlan {
  perMove: Map<string, number>;
  total: number;
  hidden: boolean;
  /** Notes that are not moving and could not be read, so their links were not updated (a count). */
  unreadable: number;
  moved: PlannedMove[];
  /** The rewrites of notes that are NOT themselves moved (a moved note's rewrite is its `content`). */
  rewrites: PlannedRewrite[];
}

/**
 * Plan every link that pointed at a moved note, across the whole vault (including moved notes' own
 * links to other moved notes), WITHOUT writing anything: the new body of every rewritten note with
 * each changed link re-parsed (RewriteScan), memoryDefense-scanned, and carrying its pre-image. The
 * real run commits exactly this plan (one write batch that also creates the moved notes), so it is
 * not recomputed after anything has moved; dry_run reads the same plan for its prediction. The
 * post-move paths are the listed ones (plus any source in a dot-folder) with each source mapped to
 * its destination, and a destination being overwritten counted once (`replacing`), so a basename
 * that is unique after the move gets its bare link.
 */
// ACL carve-out: this rewrites links in EVERY referencing note to keep links valid,
// including notes outside the caller's write whitelist. Deliberate graph-integrity
// invariant (a constrained link-text update, not arbitrary write access) — audit #12.
// The REPORT is not part of that carve-out: `perMove`/`total` count only links in notes the caller
// may read (`visible`), and `hidden` says a note the caller cannot see also held links — a flag, never
// a number or a path, so the difference cannot be used to probe a hidden note's links.
export function planMoves(args: {
  root: string;
  moveMap: Map<string, string>;
  /** The destinations being overwritten, by their name on disk. */
  replacing: ReadonlySet<string>;
  updateBacklinks: boolean;
  defense: VaultMemoryDefenseConfig;
  metrics: MetricsRecorder | undefined;
  visible: (relPath: string) => boolean;
  /** The caller's read decision (read scope AND path ACL) for a note whose backlink is rewritten. */
  mayRead: (relPath: string) => boolean;
  skips: ImmutableRewriteSkips;
}): MovesPlan {
  const { root, moveMap, replacing, defense, metrics, visible, mayRead, skips } = args;
  const { listed, notes } = vaultPaths(root, moveMap);
  const visibleFiles = new Set(listed);
  const prePaths = [...listed, ...[...moveMap.keys()].filter((p) => !visibleFiles.has(p))];
  const oldIndex = buildVaultIndex(prePaths);
  const postPaths = [
    ...new Set(prePaths.filter((p) => !replacing.has(p)).map((p) => moveMap.get(p) ?? p)),
  ];
  const postIndex = buildVaultIndex(postPaths);
  const scanPaths = args.updateBacklinks
    ? [...new Set([...notes, ...moveMap.keys()])].filter((p) => !replacing.has(p))
    : [...moveMap.keys()];

  const perMove = new Map<string, number>();
  let total = 0;
  let hidden = false;
  const moved: PlannedMove[] = [];
  const rewrites: PlannedRewrite[] = [];
  const scan = new RewriteScan(skips);
  for (const p of scanPaths) {
    const abs = resolveVaultPath(root, p);
    const toRel = moveMap.get(p);
    // a note that vanished mid-pass is skipped (a source that vanished is not a plan: its row's
    // bytes are needed). An unreadable SOURCE is a recorded refusal (RewriteScan.read); an unreadable
    // note that is not moving is skipped, as it was before, so it cannot fail the other rows.
    const isSource = toRel !== undefined;
    const note = scan.read(abs, p, isSource, isSource ? readSource : undefined);
    if (!note) {
      if (toRel !== undefined && !existsSync(abs))
        throw err.noteNotFound("source note not found", { path: p });
      continue;
    }
    const { raw, hash } = note;
    const inThisNote = new Map<string, number>();
    const rewrite =
      args.updateBacklinks && linksRewritten(p, toRel)
        ? scan.note(
            raw,
            (target) => {
              const r = resolveTarget(oldIndex, target);
              if (!r.resolved || r.target_path === undefined) return null;
              // A bare name shared with a source in a dot-folder means the note the walk lists.
              const from = r.candidates?.find((c) => visibleFiles.has(c)) ?? r.target_path;
              const to = moveMap.get(from);
              if (to === undefined) return null;
              inThisNote.set(from, (inThisNote.get(from) ?? 0) + 1);
              return newTargetFor(to, postIndex);
            },
            p,
          )
        : null;
    const rewritten = rewrite !== null && rewrite.count > 0 ? rewrite : null;
    if (rewritten) {
      if (visible(p)) {
        total += rewritten.count;
        for (const [m, n] of inThisNote) perMove.set(m, (perMove.get(m) ?? 0) + n);
      } else hidden = true;
    }
    if (toRel !== undefined) {
      // The relocated note's own bytes were scanned for its row before the plan (metrics counted
      // once there); this scan is of the final text, which only differs by its repointed links.
      const content = enforceMemoryDefenseOnNoteWrite(defense, toRel, rewritten?.text ?? raw, {
        metrics,
      }).content;
      moved.push({
        fromRel: p,
        toRel,
        fromAbs: abs,
        toAbs: resolveVaultPath(root, toRel),
        hash,
        raw,
        content,
      });
    } else if (rewritten)
      rewrites.push(plannedRewrite(abs, p, raw, rewritten, defense, metrics, mayRead(p)));
  }
  scan.refuseIfFailed();
  return { perMove, total, hidden, unreadable: scan.unreadableSkipped, moved, rewrites };
}

/** One bulk_move_notes row as the handler carries it: the caller's from/to, the resolved paths, and the
 *  outcome (`would_block` is set by dry_run, see markWouldBlock). */
export interface MoveRow {
  from: string;
  to: string;
  fromRel?: string;
  toRel?: string;
  /** `toRel` as the disk names it (diskPath). `fromRel` already is. */
  toDisk?: string;
  destExists?: boolean;
  ok: boolean;
  error?: ReturnType<ReliquaryTcError["toJSON"]>;
  would_block?: ReturnType<ReliquaryTcError["toJSON"]>;
}

/** Refuses a plan that does not move every row still reported `ok`. It runs on every plan, before a
 *  dry run reports it or a real run commits it, so no row says `ok` for a file that stays put. */
export function assertPlanMovesRows(rows: readonly MoveRow[], moved: readonly PlannedMove[]): void {
  const planned = new Set(moved.map((m) => m.fromRel));
  if (rows.some((r) => r.ok && (r.fromRel === undefined || !planned.has(r.fromRel))))
    throw err.internalError("the move plan left out a source it had accepted. Nothing was moved");
}

/** dry_run's write-gate verdict per row, with nothing written: each planned move the gate would refuse
 *  gets `would_block`, the convention_blocked error the real run raises on it. It preflights the plan's
 *  `content` through the same origin-aware gate the real run's commit uses (bulk-tools.ts), so the two
 *  agree row for row. */
export function markWouldBlock(rows: MoveRow[], moved: readonly PlannedMove[]): void {
  const byFrom = new Map(moved.map((m) => [m.fromRel, m]));
  // Every source is announced first: a name one row frees is free for the rows judged before it.
  for (const m of moved) noteWriteOrigin(m.toRel, m.fromRel);
  for (const r of rows) {
    const m = r.fromRel === undefined ? undefined : byFrom.get(r.fromRel);
    if (!r.ok || m === undefined) continue;
    try {
      preflightNoteWrite(m.toAbs, m.content);
    } catch (e) {
      if (e instanceof ReliquaryTcError && e.code === "convention_blocked")
        r.would_block = e.toJSON();
    }
  }
}

/** The write gate's verdict on each planned backlink rewrite, run before the commit trashes anything: the
 *  same preflight the batch write makes for that rewrite, so a refusal here is the refusal the batch
 *  would raise. Throws the first refusal. */
/** The report of notes the plan could not read: a count and a warning, never a path. */
export function unreadableOut(n: number): {
  unreadable_skipped?: number;
  unreadable_warning?: string;
} {
  if (n === 0) return {};
  return {
    unreadable_skipped: n,
    unreadable_warning: `${n} note${n === 1 ? "" : "s"} could not be read, so any links they hold to a moved note were not updated`,
  };
}

export function preflightRewrites(rewrites: readonly PlannedRewrite[]): void {
  for (const r of rewrites) preflightNoteWrite(r.abs, r.text);
}
