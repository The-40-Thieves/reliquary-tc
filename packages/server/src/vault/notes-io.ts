// Filesystem note IO. Reads and writes go through fd-based primitives that reject
// inode aliasing (hard links): a regular file with nlink > 1 is a second directory
// entry for the same inode, so a folder-ACL check on the alias path would otherwise
// serve a file living outside the allowed folder (C-1b — realpath cannot see a hard
// link). Writes are atomic (O_EXCL temp + rename) so a crash never leaves a half-written
// note and Obsidian's watcher sees a single replace, and the temp open is exclusive +
// no-follow on a randomized name so a planted symlink cannot hijack the write (H-4).
import {
  closeSync,
  constants,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  err,
  ReliquaryTcError,
  type VaultMemoryDefenseConfig,
} from "@the-40-thieves/reliquary-tc-shared";
import { existsNoFollow } from "../auth/key-files";
import type { MetricsRecorder } from "../metrics/registry";
import { enforceMemoryDefenseOnNoteWrite } from "../util/memory-defense";
import { redactSecrets } from "../util/redact";
import { recordPathOp } from "./acl-audit";
import { vaultDetailPath } from "./folder-links";
import { notifyManagedWrite, requireManagedWriteOwnership } from "./managed-write-ownership";
import {
  nativeIo,
  nativeOpen,
  nativeVaultIo,
  pinnedWritesAvailable,
  probePath,
  refuseJsThroughPin,
} from "./native-io";
import { assertPinnedFolderNames, walkDirectoriesNoFollow } from "./no-follow-walk";
import {
  type AppendBase,
  assertRegularSingleLink,
  enoentAt,
  openRegularRead,
  relativeEnoent,
} from "./note-read-io";
import { assertCreatableName } from "./paths";
import { O_NOFOLLOW, removeTemp, writeAll, writeTempFile } from "./temp-write";
import { splitTrashName } from "./trash-name";
import { gateNoteWrite, markBeforeNoteWrite, preflightNoteWrite } from "./write-gate";

export {
  type AppendBase,
  NO_APPEND_BASE,
  readFileChecked,
  readNote,
  readNoteBounded,
  readNoteForAppend,
  readNoteForEdit,
  readNoteReviewText,
  readNoteText,
  requireUtf8,
} from "./note-read-io";
export { nativeVaultIo };

export interface NoteStat {
  size: number;
  mtime: string;
  ctime: string;
}

export function noteExists(abs: string): { exists: boolean; type?: "file" | "folder" } {
  const probe = probePath(abs);
  if (!existsSync(probe)) return { exists: false };
  try {
    return { exists: true, type: statSync(probe).isDirectory() ? "folder" : "file" };
  } catch {
    return { exists: false };
  }
}

/** True for a native no-replace refusal (`exists: …`) — mapped to note_exists. */
function isNativeExists(e: unknown): boolean {
  return e instanceof Error && e.message.startsWith("exists:");
}

function noteExistsConcurrently(): ReliquaryTcError {
  return err.noteExists("target already exists; nothing was replaced");
}

/**
 * Create `dir` and any missing ancestors WITHOUT following a symlink: each component is lstat'ed
 * from the root down, a missing one is made with a non-recursive mkdir, and a symlinked (or
 * non-directory) component is refused (`mkdirSync(recursive)` followed a planted symlink out of the
 * vault). Shared by every vault writer and the trash move; `create: false` only verifies existing
 * components. Same rule as the native writer; a NEW Windows-hostile component is refused too.
 * Pure-JS residual: lstat and the later open are not one atomic step; the native path re-checks.
 */
export function ensureDirNoFollow(dir: string, create = true): void {
  if (create) requireManagedWriteOwnership();
  walkDirectoriesNoFollow(dir, {
    create,
    beforeCreate: (component) => assertCreatableName(component, component),
    onSymlink: (component) => {
      throw err.aclDenied("refusing a symlinked path component", {
        path: vaultDetailPath(component),
      });
    },
    onNotDirectory: (component) => {
      throw err.pathInvalid("a path component is not a directory", {
        path: vaultDetailPath(component),
      });
    },
  });
}

/** Commit `tmp` to `abs` ONLY IF `abs` does not exist: `link(tmp, abs)` fails EEXIST, then `tmp` is
 *  dropped. Without hard links the name is reserved with an O_EXCL placeholder and renamed over. */
function commitNoReplace(tmp: string, abs: string): void {
  try {
    linkSync(tmp, abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      unlinkSync(tmp);
      throw noteExistsConcurrently();
    }
    if (code !== "EPERM" && code !== "ENOSYS" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") {
      unlinkSync(tmp);
      throw e;
    }
    try {
      closeSync(
        openSync(
          abs,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
          0o600,
        ),
      );
    } catch (e2) {
      unlinkSync(tmp);
      if ((e2 as NodeJS.ErrnoException).code === "EEXIST") throw noteExistsConcurrently();
      throw e2;
    }
    try {
      renameSync(tmp, abs);
    } catch (e3) {
      removeTemp(abs);
      removeTemp(tmp);
      throw e3;
    }
    return;
  }
  // The target now exists under its final name; a temp name we cannot drop is only litter.
  try {
    unlinkSync(tmp);
  } catch {
    // best-effort cleanup: nothing more to do if the removal fails
  }
}

export interface WriteFileOpts {
  /** No-replace commit: an existing target throws note_exists. */
  exclusive?: boolean;
  /** The leaf existed and replaceDestination just trashed it: re-creating it mints no NEW name, so
   *  the hostile-name refusal is skipped. Set only by replaceDestination. */
  replacesExisting?: boolean;
  /** Skip the write gate (write-gate.ts): only where the bytes were already checked at staging, or
   *  on an internal undo. */
  ungated?: true;
}

/** Atomic binary write: the note writer's temp + rename and symlink-safe open, for raw bytes.
 *  `exclusive` makes the final step a no-replace commit: an existing target is never replaced and
 *  throws note_exists — the race-free form of an `overwrite: false` check-then-write. */
export function writeFileAtomic(
  abs: string,
  data: Buffer,
  createDirs = true,
  opts: WriteFileOpts = {},
): void {
  requireManagedWriteOwnership();
  recordPathOp("write", abs);
  if (!opts.ungated) gateNoteWrite(abs, data);
  // Backstop for writers that skipped enforcePathAcl("write"): creating a Windows-hostile leaf name
  // is refused here too (an existing file stays updatable in place).
  const nativeWrite = opts.exclusive
    ? nativeIo?.safeWriteNoteExclusive
    : nativeIo?.safeWriteNoteAtomic;
  // Refuse a pinned path unless the addon verifies pins on writes; else reroute it through the pin.
  if (!nativeWrite || !pinnedWritesAvailable()) refuseJsThroughPin(abs);
  const { path, pinned } = nativeWrite ? nativeOpen(abs) : { path: abs, pinned: undefined };
  if (!opts.replacesExisting && !existsNoFollow(path))
    assertCreatableName(basename(abs), basename(abs));
  const nativeMkdirs = pinned !== undefined && createDirs;
  if (nativeMkdirs) assertPinnedFolderNames(path, pinned, nativeIo?.pinnedMkdir === true);
  else if (createDirs) ensureDirNoFollow(dirname(path));
  if (nativeIo && nativeWrite) {
    notifyManagedWrite(pinned === undefined ? [abs] : undefined);
    try {
      nativeWrite(path, data, pinned, nativeMkdirs);
      return;
    } catch (e) {
      if (isNativeExists(e)) throw noteExistsConcurrently();
      // A safe-write rejection (a symlinked path component, or the target itself a symlink) is
      // acl_denied. An unpinned path with a missing parent (createDirs=false) keeps ENOENT semantics,
      // matching the JS temp-open below. A pinned refusal is never remapped, as hardDelete does.
      if (pinned === undefined && !existsSync(dirname(path)))
        throw enoentAt("no such file or directory, open", abs);
      throw err.aclDenied(`safe write refused the path: ${(e as Error).message}`, {
        path: vaultDetailPath(abs),
      });
    }
  }
  let tmp: string;
  try {
    tmp = writeTempFile(abs, data, false);
  } catch (e) {
    throw relativeEnoent(e, "no such file or directory, open", abs);
  }
  try {
    notifyManagedWrite([abs]);
    if (opts.exclusive) commitNoReplace(tmp, abs);
    else renameSync(tmp, abs);
  } catch (e) {
    removeTemp(tmp);
    throw relativeEnoent(e, "no such file or directory, open", abs);
  }
}

export interface StagedWrite {
  commit(): void;
  discard(): void;
}

export function stageNoteWrite(
  abs: string,
  content: string,
  createDirs: boolean,
  opts: WriteFileOpts = {},
): StagedWrite {
  requireManagedWriteOwnership();
  const data = Buffer.from(content, "utf8");
  if (!opts.ungated) gateNoteWrite(abs, data);
  if (nativeIo && !pinnedWritesAvailable()) refuseJsThroughPin(abs);
  if (nativeIo)
    return {
      // Already checked above: the commit must not be checked a second time.
      commit: () => writeFileAtomic(abs, data, createDirs, { ...opts, ungated: true }),
      discard() {},
    };
  refuseJsThroughPin(abs);
  if (!opts.replacesExisting && !existsNoFollow(abs))
    assertCreatableName(basename(abs), basename(abs));
  if (createDirs) ensureDirNoFollow(dirname(abs));
  const tmp = writeTempFile(abs, data, true);
  let settled = false;
  return {
    commit() {
      requireManagedWriteOwnership();
      recordPathOp("write", abs);
      if (settled) throw new Error("staged write already settled");
      settled = true;
      try {
        notifyManagedWrite([abs]);
        if (opts.exclusive) commitNoReplace(tmp, abs);
        else renameSync(tmp, abs);
      } catch (e) {
        removeTemp(tmp);
        throw e;
      }
    },
    discard() {
      if (settled) return;
      settled = true;
      removeTemp(tmp);
    },
  };
}

/**
 * Move `fromAbs` onto `toAbs` WITHOUT replacing an existing target or following a symlink in either
 * path (native: parents opened no-follow; JS: lstat'ed components, then link + unlink). An occupied
 * target throws note_exists. The primitive behind trashNote and its rollback. `fromOp` is what
 * the ACL audit holds the caller to on `fromAbs`: moving a file aside as a step of writing it is a
 * write, not a delete.
 */
type SourceOp = "delete" | "write";
export function moveNoReplace(fromAbs: string, toAbs: string, fromOp: SourceOp = "delete"): void {
  requireManagedWriteOwnership();
  recordPathOp(fromOp, fromAbs);
  recordPathOp("write", toAbs);
  if (nativeIo?.safeRenameNoReplace) {
    try {
      const from = nativeOpen(fromAbs);
      const to = nativeOpen(toAbs);
      const unpinned = from.pinned === undefined && to.pinned === undefined;
      notifyManagedWrite(unpinned ? [fromAbs, toAbs] : undefined);
      nativeIo.safeRenameNoReplace(from.path, to.path, from.pinned, to.pinned);
      return;
    } catch (e) {
      if (isNativeExists(e)) throw noteExistsConcurrently();
      if (!existsSync(fromAbs)) throw enoentAt("no such file or directory, rename", fromAbs);
      throw err.aclDenied(`safe rename refused the path: ${(e as Error).message}`, {
        path: vaultDetailPath(toAbs),
      });
    }
  }
  refuseJsThroughPin(fromAbs);
  refuseJsThroughPin(toAbs);
  for (const abs of [fromAbs, toAbs]) {
    try {
      ensureDirNoFollow(dirname(abs), false);
    } catch (e) {
      throw relativeEnoent(e, "no such file or directory, rename", abs);
    }
  }
  try {
    notifyManagedWrite([fromAbs, toAbs]);
    linkSync(fromAbs, toAbs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw noteExistsConcurrently();
    if (code === "ENOENT")
      throw enoentAt("no such file or directory, rename", existsSync(fromAbs) ? toAbs : fromAbs);
    // No hard links here (FAT/exFAT, some network mounts). A rename would REPLACE a destination
    // created after any check, so copy the bytes with an exclusive create instead, then drop the
    // source: still no-replace, never check-then-rename.
    if (code !== "EPERM" && code !== "ENOSYS" && code !== "ENOTSUP" && code !== "EOPNOTSUPP")
      throw e;
    copyExclusiveThenUnlink(fromAbs, toAbs);
    return;
  }
  try {
    unlinkSync(fromAbs);
  } catch (e) {
    // The old name is held open (AV scanner, Windows): undo the new link, so a failed move never
    // leaves the file under both names, then surface the error as renameSync would have.
    try {
      unlinkSync(toAbs);
    } catch {
      // best-effort cleanup: nothing more to do if the removal fails
    }
    throw relativeEnoent(e, "no such file or directory, rename", fromAbs);
  }
}

/** {@link moveNoReplace} without hard links: O_EXCL-create the destination from the source's bytes
 *  (EEXIST is note_exists), then unlink the source; a failure removes the new destination again. */
function copyExclusiveThenUnlink(fromAbs: string, toAbs: string): void {
  const { fd: src } = openRegularRead(fromAbs);
  let data: Buffer;
  let mode: number;
  try {
    const st = assertRegularSingleLink(src, fromAbs);
    mode = st.mode & 0o777;
    data = readFileSync(src);
  } finally {
    closeSync(src);
  }
  let dst: number;
  try {
    dst = openSync(
      toAbs,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
      mode,
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw noteExistsConcurrently();
    throw e;
  }
  try {
    try {
      writeAll(dst, data);
    } finally {
      closeSync(dst);
    }
    unlinkSync(fromAbs);
  } catch (e) {
    try {
      unlinkSync(toAbs);
    } catch {
      // best-effort cleanup: nothing more to do if the removal fails
    }
    throw e;
  }
}

export function writeNoteAtomic(
  abs: string,
  content: string,
  createDirs = true,
  opts: WriteFileOpts = {},
): void {
  writeFileAtomic(abs, Buffer.from(content, "utf8"), createDirs, opts);
}

/** Write `next`, which is `base.raw` with text added at its end. Bytes `readNoteForAppend` kept are
 *  written back as they were, with only the added text after them. */
export function writeAppended(
  abs: string,
  base: AppendBase,
  next: string,
  createDirs = true,
  opts: WriteFileOpts = {},
): void {
  if (base.kept === null) {
    writeNoteAtomic(abs, next, createDirs, opts);
    return;
  }
  const added = Buffer.from(next.slice(base.raw.length), "utf8");
  writeFileAtomic(abs, Buffer.concat([base.kept, added]), createDirs, opts);
}

/**
 * The memory-defense-guarded entry point for a note-content writer with a vault's memoryDefense
 * config in hand (instead of hand-composing `enforceMemoryDefenseOnNoteWrite` + `writeNoteAtomic`).
 * Refuses a secret-shaped `path` and scans/redacts `content` BEFORE persisting; `off` mode is a
 * passthrough. Returns the persisted (possibly redacted) content.
 */
export function writeNoteAtomicGuarded(
  abs: string,
  path: string,
  content: string,
  createDirs: boolean,
  config: VaultMemoryDefenseConfig | undefined,
  opts: { metrics?: MetricsRecorder; exclusive?: boolean; mark?: () => void } = {},
): { content: string; redactions: number } {
  const scan = enforceMemoryDefenseOnNoteWrite(config, path, content, opts);
  markBeforeNoteWrite(opts.mark, abs, scan.content);
  writeNoteAtomic(abs, scan.content, createDirs, { exclusive: opts.exclusive ?? false });
  return scan;
}

export function statNote(abs: string): NoteStat | null {
  const probe = probePath(abs);
  try {
    const s = statSync(probe);
    return {
      size: s.size,
      mtime: new Date(s.mtimeMs).toISOString(),
      ctime: new Date(s.ctimeMs).toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * Soft-delete: move a note into the vault's `.trash/` mirror (Obsidian trash). Returns the
 * vault-relative trash path. A name collision gets a ` (n)` suffix, chosen by the no-replace move
 * itself refusing an occupied name (no check-then-rename window). A symlinked `.trash` (or any
 * symlinked component) is refused, never followed.
 */
export function trashNote(root: string, relPath: string, op: SourceOp = "delete"): string {
  const { stem, ext } = splitTrashName(relPath);
  const src = join(root, relPath);
  for (let i = 0; ; i++) {
    const candidate = i === 0 ? relPath : `${stem} (${i})${ext}`;
    const dest = join(root, ".trash", candidate);
    ensureDirNoFollow(dirname(dest));
    try {
      moveNoReplace(src, dest, op);
      return `.trash/${candidate}`;
    } catch (e) {
      if (!(e instanceof ReliquaryTcError && e.code === "note_exists") || i >= 10_000) throw e;
    }
  }
}

/** True when `trashedRel` is a name {@link trashNote} could have given `relPath`. */
function isTrashNameOf(trashedRel: string, relPath: string): boolean {
  if (trashedRel === `.trash/${relPath}`) return true;
  const { stem, ext } = splitTrashName(relPath);
  const head = `.trash/${stem} (`;
  const tail = `)${ext}`;
  return (
    trashedRel.length > head.length + tail.length &&
    trashedRel.startsWith(head) &&
    trashedRel.endsWith(tail) &&
    /^\d+$/.test(trashedRel.slice(head.length, trashedRel.length - tail.length))
  );
}

/** Put a file trashed by {@link trashNote} back at `destAbs` (no-follow, no-replace: a re-created
 *  path throws note_exists). `destAbs` must be the path it was trashed from: the move performs no
 *  name check, so this is what stops a restore minting a new (hostile) name. */
export function restoreTrashed(root: string, trashedRel: string, destAbs: string): void {
  const rel = relative(root, destAbs).split(sep).join("/");
  if (rel === "" || rel.startsWith("..") || !isTrashNameOf(trashedRel, rel))
    throw err.pathInvalid("a trashed file is restored only to the path it was trashed from", {
      path: redactSecrets(rel).text,
    });
  moveNoReplace(join(root, trashedRel), destAbs);
}

/** Options {@link replaceDestination} hands the write step (pass to the writer). */
export interface ReplaceWriteOpts {
  exclusive: true;
  replacesExisting: boolean;
}

/**
 * The one step behind every overwrite (move_note, copy_note, move_attachment, bulk_move_notes,
 * write_attachment): trash the existing destination, create the new one exclusively, and on ANY
 * failure put the destination back where it was. The caller runs EVERY refusal (ACL, memoryDefense
 * scan, prev_hash, confirmation) BEFORE calling; the destructive part starts here.
 *
 * `markEffectCommitted` fires once the change is not undone: after the write landed, or when the
 * write failed AND the rollback could not restore. A rolled-back failure changed nothing, so the
 * retry is a clean re-run, not an indeterminate_outcome.
 *
 * An existing Windows-hostile name (legal on Linux: `a:b.md`) is replaced in place: it already
 * existed, so re-creating it mints nothing new.
 */
export function replaceDestination<T = void>(args: {
  root: string;
  toRel: string;
  toAbs: string;
  replacing: boolean;
  write: (opts: ReplaceWriteOpts) => T;
  markEffectCommitted?: () => void;
  /** The bytes `write` will land at toAbs, when known: the write gate checks them before the trash. */
  checkText?: string;
}): { trashedTo: string | null; value: T } {
  if (args.checkText !== undefined) preflightNoteWrite(args.toAbs, args.checkText);
  const trashedTo = args.replacing ? trashNote(args.root, args.toRel, "write") : null;
  let value: T;
  try {
    value = args.write({ exclusive: true, replacesExisting: trashedTo !== null });
  } catch (e) {
    if (trashedTo !== null) {
      try {
        restoreTrashed(args.root, trashedTo, args.toAbs);
      } catch {
        args.markEffectCommitted?.();
      }
    }
    throw e;
  }
  args.markEffectCommitted?.();
  return { trashedTo, value };
}

/**
 * Permanently remove the file at `abs` (a missing one is not an error). Native: `unlinkat` on a
 * parent opened following no symlink, through the pinned directory under a pinned folder, so a
 * symlink retargeted after the caller's ACL decision cannot redirect the delete. Without the native
 * primitive a path through a pinned folder is refused (vault/native-io.ts).
 */
export function hardDelete(abs: string): void {
  requireManagedWriteOwnership();
  recordPathOp("delete", abs);
  if (nativeIo?.safeUnlink) {
    const { path, pinned } = nativeOpen(abs);
    notifyManagedWrite(pinned === undefined ? [abs] : undefined);
    try {
      nativeIo.safeUnlink(path, pinned);
      return;
    } catch (e) {
      // A parent that is not there leaves nothing to remove, as `rmSync({ force })` would say.
      if (pinned === undefined && !existsSync(dirname(abs))) return;
      throw err.aclDenied(`safe delete refused the path: ${(e as Error).message}`, {
        path: vaultDetailPath(abs),
      });
    }
  }
  refuseJsThroughPin(abs);
  notifyManagedWrite([abs]);
  rmSync(abs, { force: true });
}
