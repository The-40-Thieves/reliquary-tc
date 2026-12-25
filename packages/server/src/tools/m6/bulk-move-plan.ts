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
import { buildVaultIndex, resolveTarget, type VaultIndex } from "../../vault/links";
import { type PlannedRewrite, plannedRewrite, RewriteScan } from "../../vault/move-plan";
import { readFileChecked } from "../../vault/note-read-io";
import { resolveVaultPath, resolveVaultPathChecked } from "../../vault/paths";
import { noteWriteOrigin, preflightNoteWrite } from "../../vault/write-gate";

const isMarkdown = (p: string): boolean => /\.md$/i.test(p);

const foldPath = (p: string): string => p.normalize("NFC").toLowerCase();

/** The path the plan knows an existing source by. On a case-insensitive disk `Dir/A.md` opens
 *  `dir/a.md`, the only spelling the vault walk lists; a symlinked path stays as given. Refuses a
 *  source that is not UTF-8: the move writes it back as text, which would replace its bytes. */
export function plannedSource(root: string, fromRel: string, toRel: string): string {
  const onDisk = resolveVaultPathChecked(root, fromRel).aclRel;
  const rel = foldPath(onDisk) === foldPath(fromRel) ? onDisk : fromRel;
  if (rel === toRel) throw err.invalidInput("from and to are identical", { path: fromRel });
  let bytes: Buffer;
  try {
    bytes = readFileChecked(resolveVaultPath(root, rel));
  } catch {
    return rel; // the plan reads it again and refuses with the reason
  }
  if (!isUtf8(bytes))
    throw err.invalidInput(
      "source is not UTF-8 text, so moving it as a note would change its bytes; use move_attachment for an attachment",
      { path: fromRel },
    );
  return rel;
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
  /** The bytes `hash` is of: what the source removal compares against. */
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
 * post-move paths are `prePaths` (plus any source the walk does not list: another extension, or a
 * note in a dot-folder) with each source mapped to its destination, and a destination
 * being overwritten counted once (`replacing`), so a basename that is unique after the move gets
 * its bare link.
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
  prePaths: string[];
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
  const walked = new Set(args.prePaths);
  const prePaths = [...args.prePaths, ...[...moveMap.keys()].filter((p) => !walked.has(p))];
  const oldIndex = buildVaultIndex(prePaths);
  const postPaths = [
    ...new Set(prePaths.filter((p) => !replacing.has(p)).map((p) => moveMap.get(p) ?? p)),
  ];
  const postIndex = buildVaultIndex(postPaths);
  const scanPaths = args.updateBacklinks
    ? prePaths.filter((p) => !replacing.has(p))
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
    const note = scan.read(abs, p, toRel !== undefined);
    if (!note) {
      if (toRel !== undefined && !existsSync(abs))
        throw err.noteNotFound("source note not found", { path: p });
      continue;
    }
    const { raw, hash } = note;
    const inThisNote = new Map<string, number>();
    // Only a note's links are rewritten: a canvas that moves keeps its text.
    const hasLinks = isMarkdown(p) || (toRel !== undefined && isMarkdown(toRel));
    const rewrite =
      args.updateBacklinks && hasLinks
        ? scan.note(
            raw,
            (target) => {
              const r = resolveTarget(oldIndex, target);
              if (!r.resolved || r.target_path === undefined) return null;
              // A bare name shared with a source in a dot-folder means the note the walk lists.
              const from = r.candidates?.find((c) => walked.has(c)) ?? r.target_path;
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
