// THE-562 P1.6: the governed note-write sequence, shared by write_note and reflect.persist so the
// two cannot drift. A raw writeFileSync bypasses the snapshot (no recovery point on overwrite), the
// atomic tmp+rename (a reader can catch a torn file), and index-on-write + generation bump (the note
// is never indexed and stale caches are not invalidated). Route derived-note writes through here.
import { err, type VaultMemoryDefenseConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { Database } from "../db/types";
import type { MetricsRecorder } from "../metrics/registry";
import { enforceMemoryDefenseOnNoteWrite } from "../util/memory-defense";
import { casConflict } from "./cas";
import { hasManagedReviewOwnership, requireManagedWriteOwnership } from "./managed-write-ownership";
import { noteExists, readNote, readNoteReviewText, writeNoteAtomic } from "./notes-io";
import { contentHash, normalizeVaultPath, resolveVaultPath } from "./paths";
import { MAX_REVIEW_TEXT_BYTES } from "./review-text";
import { captureSnapshot } from "./snapshots";
import { preflightNoteWrite } from "./write-gate";

export interface GovernedWriteDeps {
  snapshots?: { enabled: boolean; retention: number };
  reindex?: (vaultId: string, path: string, content: string) => void;
  now?: () => number;
  /** a caller that has NOT already scanned `params.content` itself (write_note pre-scans
   *  before calling this) passes its vault's memoryDefense config here so this governed-write
   *  chokepoint scans/refuses before persisting — reflect.persist's model-synthesized note is the
   *  motivating caller. Absent -> no scan (`off`-mode passthrough), same default as every other
   *  memoryDefense seam. A caller that already scanned may omit this; re-scanning already-redacted
   *  content is idempotent, not harmful, so passing it anyway is also safe. */
  memoryDefense?: VaultMemoryDefenseConfig;
  metrics?: MetricsRecorder;
  /** THE-572: `ctx.markEffectCommitted` from the calling handler's dispatch, when the call carries
   *  an idempotency key. This sequence is multi-step — the snapshot ledger row commits before the
   *  note is written — so without the signal a `writeNoteAtomic` throw released the claim and a
   *  retry captured a SECOND snapshot of the same unchanged content, consuming a retention slot
   *  that would otherwise hold a genuinely distinct recovery point. */
  markEffectCommitted?: () => void;
}

export interface GovernedWriteParams {
  vaultId: string;
  root: string;
  rel: string;
  content: string;
  op: string;
  createDirs: boolean;
  /** Optional expected readable note version; null means no existing note.
   *  This recheck is not a filesystem transaction against external writers. */
  expectedBefore?: string | null;
  /** Additional internal integrity constraint, never a confirmation or a read grant.
   * Callers must already authorize the operation and both versions. */
  expectedExactReplacement?: ExactNoteReplacement;
}

export interface ExactNoteReplacement {
  readonly vaultId: string;
  readonly root: string;
  readonly rel: string;
  readonly before: string;
  readonly after: string;
}

function validReviewReplacement(content: string): boolean {
  return (
    Buffer.byteLength(content, "utf8") <= MAX_REVIEW_TEXT_BYTES &&
    Buffer.from(content, "utf8").toString("utf8") === content
  );
}

/** Capture only after the caller and reviewer have independent read authority and
 * the governed write planning has produced its final policy-processed text.
 * The record contains no confirmation or execution authority. */
export function captureExactNoteReplacement(
  params: Pick<GovernedWriteParams, "vaultId" | "root" | "rel" | "content"> & {
    expectedBefore: string;
  },
): ExactNoteReplacement | undefined {
  if (!/\.md$/i.test(params.rel) || !validReviewReplacement(params.content)) return undefined;
  try {
    requireManagedWriteOwnership();
    if (normalizeVaultPath(params.rel) !== params.rel) return undefined;
    const current = readNoteReviewText(resolveVaultPath(params.root, params.rel));
    if (current.kind !== "text" || contentHash(current.text) !== params.expectedBefore)
      return undefined;
    return Object.freeze({
      vaultId: params.vaultId,
      root: params.root,
      rel: params.rel,
      before: current.text,
      after: params.content,
    });
  } catch {
    return undefined;
  }
}

function checkExactReplacement(
  params: GovernedWriteParams,
  abs: string,
  content: string,
  exists: ReturnType<typeof noteExists>,
  expected: ExactNoteReplacement,
): { raw: string; hash: string } {
  const mismatch = () =>
    casConflict("reviewed replacement no longer matches", { path: params.rel });
  if (
    params.op !== "write_note" ||
    !/\.md$/i.test(params.rel) ||
    expected.vaultId !== params.vaultId ||
    expected.root !== params.root ||
    expected.rel !== params.rel ||
    !exists.exists ||
    exists.type !== "file" ||
    !validReviewReplacement(content) ||
    content !== expected.after
  )
    throw mismatch();
  let current: ReturnType<typeof readNoteReviewText>;
  try {
    current = readNoteReviewText(abs);
  } catch {
    throw mismatch();
  }
  if (current.kind !== "text" || current.text !== expected.before) throw mismatch();
  return { raw: current.text, hash: contentHash(current.text) };
}

function exactReplacementWasWritten(abs: string, content: string): boolean {
  try {
    const current = readNoteReviewText(abs);
    return current.kind === "text" && current.text === content;
  } catch {
    return false;
  }
}

/** Internal consistency check after current caller/reviewer policy and content
 * processing. Positive ownership is required; matching is not read or write authority. */
export function managedReviewEffectMatches(
  expected: ExactNoteReplacement,
  current: Pick<GovernedWriteParams, "vaultId" | "root" | "rel" | "content">,
): boolean {
  try {
    if (!hasManagedReviewOwnership(current.root) || normalizeVaultPath(current.rel) !== current.rel)
      return false;
    if (
      expected.vaultId !== current.vaultId ||
      expected.root !== current.root ||
      expected.rel !== current.rel
    )
      return false;
    const abs = resolveVaultPath(current.root, current.rel);
    checkExactReplacement(
      { ...current, op: "write_note", createDirs: false },
      abs,
      current.content,
      noteExists(abs),
      expected,
    );
    return true;
  } catch {
    return false;
  }
}

/** `content`/`redactions` mirror `enforceMemoryDefenseOnNoteWrite`'s own return shape — the
 *  persisted (possibly redacted) content, and how much of it was redacted (0 when
 *  `deps.memoryDefense` is absent/`off`, or a caller pre-scanned and passed nothing to redact
 *  here). Most existing callers (write_note) ignore the return value; they already scanned. */
export function persistGovernedNote(
  db: Database,
  deps: GovernedWriteDeps,
  params: GovernedWriteParams,
): { content: string; redactions: number } {
  requireManagedWriteOwnership();
  // reflect.persist (a model-synthesized note, never pre-scanned by its caller) is the
  // gap this closes — scan the FINAL persisted body before anything below touches disk, same
  // "vault-wide once mode !== off" policy every other note-write guard applies.
  const scan = enforceMemoryDefenseOnNoteWrite(deps.memoryDefense, params.rel, params.content, {
    metrics: deps.metrics,
  });
  const content = scan.content;
  const abs = resolveVaultPath(params.root, params.rel);
  // The write gate runs before the claim is marked and before the snapshot below: a refusal leaves no trace.
  preflightNoteWrite(abs, content);
  const ex = noteExists(abs);
  const checked =
    params.expectedExactReplacement !== undefined
      ? checkExactReplacement(params, abs, content, ex, params.expectedExactReplacement)
      : params.expectedBefore !== undefined && ex.exists && ex.type === "file"
        ? readNote(abs)
        : undefined;
  if (
    params.expectedBefore !== undefined &&
    (ex.type === "folder" || params.expectedBefore !== (checked?.hash ?? null))
  )
    throw casConflict("note changed before persistence", { path: params.rel });
  // THE-572: everything above is a read; the snapshot below is the first durable effect.
  deps.markEffectCommitted?.();
  if (ex.exists) {
    const prev = checked ?? readNote(abs);
    captureSnapshot(
      db,
      deps.snapshots,
      params.vaultId,
      params.rel,
      prev.raw,
      params.op,
      deps.now ?? Date.now,
    );
  }
  // A path that did not exist at the check above is created EXCLUSIVELY: a concurrent creator
  // (another process) wins the name and this write fails note_exists instead of clobbering it.
  writeNoteAtomic(
    abs,
    content,
    params.expectedExactReplacement === undefined && params.createDirs,
    { exclusive: !ex.exists },
  );
  // The effect marker and snapshot already exist. An unavailable or different
  // post-write version is uncertainty, not a pre-write CAS refusal.
  if (params.expectedExactReplacement !== undefined && !exactReplacementWasWritten(abs, content))
    throw err.internalError("reviewed replacement outcome uncertain");
  deps.reindex?.(params.vaultId, params.rel, content);
  return { content, redactions: scan.redactions };
}
