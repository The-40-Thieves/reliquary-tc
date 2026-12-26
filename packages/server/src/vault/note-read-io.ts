import { isUtf8 } from "node:buffer";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  type Stats,
} from "node:fs";
import { dirname, normalize } from "node:path";
import { err, ReliquaryTcError } from "@the-40-thieves/reliquary-tc-shared";
import { vaultDetailPath } from "./folder-links";
import { type NativeVaultIo, nativeIo, nativeOpen, refuseJsThroughPin } from "./native-io";
import { readIo, readIoError } from "./native-read-error";
import { verifyWalkedDirectories, walkDirectoriesNoFollow } from "./no-follow-walk";
import { contentHash } from "./paths";
import { inspectNoteReviewText, MAX_REVIEW_TEXT_BYTES } from "./review-text";
import { O_NOFOLLOW } from "./temp-write";

// O_NOFOLLOW and O_NONBLOCK are POSIX-only (undefined on Windows Node): 0 is a no-op there, and the
// st_nlink inode check is the cross-platform guard.
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

// Prefer the native, symlink-safe, TOCTOU-free open when the compiled module is loaded: it follows
// no symlink in any path component (vault/native-io.ts). Without it, the JS path lstats every
// component and verifies the opened leaf's identity. That refuses stable links on every platform;
// unlike openat, it cannot make the intermediate component checks atomic with the leaf open.
function nativeRead(io: NativeVaultIo, abs: string): Buffer {
  const { path, pinned } = nativeOpen(abs);
  return io.safeReadNote(path, pinned);
}

const fallbackReadRefused = (message: string, abs: string): ReliquaryTcError =>
  err.aclDenied(`safe open refused the path: ${message}`, { path: vaultDetailPath(abs) });

export function openRegularRead(abs: string): { fd: number; stat: BigIntStats } {
  // O_NONBLOCK stops a swapped FIFO hanging the open; regular-file reads ignore it, so it stays set.
  const fd = openSync(abs, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw err.pathInvalid("not a regular file", { path: vaultDetailPath(abs) });
    return { fd, stat };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

const readWalkOptions = (abs: string) => ({
  create: false,
  onSymlink: (component: string): never => {
    throw fallbackReadRefused(
      `refusing symlinked or missing path component: ${JSON.stringify(component)}`,
      abs,
    );
  },
  onNotDirectory: (component: string): never => {
    throw fallbackReadRefused(
      `refusing symlinked or missing path component: ${JSON.stringify(component)}`,
      abs,
    );
  },
});

/** An ENOENT that names the path relative to the vault: Node's own message carries the host path. */
export function enoentAt(detail: string, abs: string): NodeJS.ErrnoException {
  const enoent = new Error(`ENOENT: ${detail} '${vaultDetailPath(abs)}'`) as NodeJS.ErrnoException;
  enoent.code = "ENOENT";
  return enoent;
}

/** `e` itself, unless it is Node's own ENOENT: then the vault-relative one. */
export function relativeEnoent(e: unknown, detail: string, abs: string): unknown {
  const raw = !(e instanceof ReliquaryTcError) && (e as NodeJS.ErrnoException).code === "ENOENT";
  return raw ? enoentAt(detail, abs) : e;
}

/** Classify a native refusal without following any component while deciding ENOENT vs refusal. */
function mapNativeReadError(e: unknown, abs: string): never {
  if ((e as Error)?.message?.startsWith("io:")) throw readIoError(e, abs);
  // Classify the path the native open actually walked: under a configured pinned folder that is
  // the real directory, not the alias spelling, so a missing note there stays ENOENT.
  const path = normalize(nativeOpen(abs).path);
  try {
    walkDirectoriesNoFollow(dirname(path), readWalkOptions(path));
    const leaf = lstatSync(path);
    if (leaf.isSymbolicLink()) {
      throw fallbackReadRefused("refusing symlinked or missing file", path);
    }
    if (!leaf.isFile()) {
      throw err.pathInvalid("not a regular file", { path: vaultDetailPath(path) });
    }
  } catch (error) {
    if (error instanceof ReliquaryTcError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw enoentAt("no such file, open", path);
    }
    throw fallbackReadRefused("native path classification failed", path);
  }
  throw fallbackReadRefused((e as Error).message, path);
}

/**
 * Open a JS-fallback read without following a stable symlink or junction in any component.
 * `refuseJsThroughPin` stays first so configured-folder callers retain its more specific message.
 * The opened-leaf identity check closes the lstat/open swap for the leaf; only the native openat
 * walk can make the intermediate checks and open one atomic descriptor-relative operation.
 */
function fallbackOpen(abs: string): number {
  const path = normalize(abs);
  refuseJsThroughPin(path);
  let ancestors: ReturnType<typeof walkDirectoriesNoFollow>;
  let leaf: BigIntStats;
  try {
    ancestors = walkDirectoriesNoFollow(dirname(path), readWalkOptions(path));
    leaf = lstatSync(path, { bigint: true });
  } catch (error) {
    throw relativeEnoent(error, "no such file, open", path);
  }
  if (leaf.isSymbolicLink()) {
    throw fallbackReadRefused("refusing symlinked or missing file", path);
  }
  if (!leaf.isFile()) {
    throw err.pathInvalid("not a regular file", { path: vaultDetailPath(path) });
  }

  let fd: number;
  let opened: BigIntStats;
  try {
    ({ fd, stat: opened } = openRegularRead(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") {
      throw fallbackReadRefused("refusing symlinked or missing file", path);
    }
    throw relativeEnoent(e, "no such file, open", path);
  }
  try {
    if (opened.dev !== leaf.dev || opened.ino !== leaf.ino) {
      throw fallbackReadRefused("file changed while opening", path);
    }
    if (process.platform === "linux") {
      try {
        if (normalize(readlinkSync(`/proc/self/fd/${fd}`)) !== path) {
          throw fallbackReadRefused("opened file resolved to an unexpected path", path);
        }
        return fd;
      } catch (e) {
        if (e instanceof ReliquaryTcError) throw e;
        // procfs is optional; fall through to the ancestor identity check when it is unavailable.
      }
    }
    verifyWalkedDirectories(ancestors, (component) => {
      throw fallbackReadRefused(
        `path component changed while opening: ${JSON.stringify(component)}`,
        path,
      );
    });
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

/** Fail closed on inode aliasing: a hard link (nlink > 1) could alias a file outside the folder ACL
 *  into an allowed path, which realpath cannot see (C-1b). fstat is on the OPEN fd: no TOCTOU. */
export function assertRegularSingleLink(fd: number, abs: string): Stats {
  const st = fstatSync(fd);
  if (!st.isFile()) throw err.pathInvalid("not a regular file", { path: vaultDetailPath(abs) });
  if (st.nlink > 1)
    throw err.aclDenied("refusing to read a hard-linked file (inode aliasing)", {
      path: vaultDetailPath(abs),
    });
  return st;
}

export function readNote(abs: string): { raw: string; hash: string } {
  if (nativeIo) {
    try {
      const raw = nativeRead(nativeIo, abs).toString("utf8");
      return { raw, hash: contentHash(raw) };
    } catch (e) {
      mapNativeReadError(e, abs);
    }
  }
  const fd = readIo(() => fallbackOpen(abs), abs);
  try {
    readIo(() => assertRegularSingleLink(fd, abs), abs);
    const raw = readIo(() => readFileSync(fd, "utf8"), abs);
    return { raw, hash: contentHash(raw) };
  } finally {
    closeSync(fd);
  }
}

/** readNote, plus whether the file's bytes are UTF-8. When they are not, `raw` holds U+FFFD in place of
 *  each invalid byte, so writing it back would change the file. */
export function readNoteText(abs: string): { raw: string; hash: string; utf8: boolean } {
  const bytes = readFileChecked(abs);
  const raw = bytes.toString("utf8");
  return { raw, hash: contentHash(raw), utf8: isUtf8(bytes) };
}

/** Refuse to save an edit of a file that is not UTF-8: an edit saves the whole note from its decoded
 *  text, which would turn each invalid byte into U+FFFD. Call it before the snapshot, the confirmation
 *  and the effect mark, so a refusal leaves nothing behind, and only for a caller who may read the
 *  note: the refusal says something about its bytes. */
export function requireUtf8(note: { utf8: boolean }, abs: string): void {
  if (!note.utf8)
    throw err.invalidInput(
      "the file is not UTF-8 text, so saving this edit would change its other bytes; convert it to UTF-8 first",
      { path: vaultDetailPath(abs) },
    );
}

/** readNoteText and requireUtf8 in one, for a call that always writes the note back. One that may
 *  leave the note as it is calls them apart, and is refused only when it would write. */
export function readNoteForEdit(abs: string): { raw: string; hash: string } {
  const note = readNoteText(abs);
  requireUtf8(note, abs);
  return { raw: note.raw, hash: note.hash };
}

/** A note about to get text added at its end. `kept` is set when its bytes are not UTF-8. */
export interface AppendBase {
  raw: string;
  hash: string;
  kept: Buffer | null;
}

/** The base of an append that creates its note. */
export const NO_APPEND_BASE: AppendBase = { raw: "", hash: "", kept: null };

/** readNoteForEdit for an append. A caller who may not read the note is not refused, because that would
 *  tell it how the note is encoded: `kept` holds the bytes, and `writeAppended` writes after them. */
export function readNoteForAppend(abs: string, mayRead: boolean): AppendBase {
  const bytes = readFileChecked(abs);
  const raw = bytes.toString("utf8");
  const utf8 = isUtf8(bytes);
  if (mayRead) requireUtf8({ utf8 }, abs);
  return { raw, hash: contentHash(raw), kept: utf8 ? null : bytes };
}

/** readNote with a byte ceiling: `raw` is null over `maxBytes`; the JS path reads at most one byte past it. */
export function readNoteBounded(abs: string, maxBytes: number): { raw: string | null } {
  if (nativeIo) {
    try {
      const buf = nativeRead(nativeIo, abs);
      return { raw: buf.length > maxBytes ? null : buf.toString("utf8") };
    } catch (e) {
      mapNativeReadError(e, abs);
    }
  }
  return { raw: readFallbackBounded(abs, maxBytes)?.toString("utf8") ?? null };
}

function readFallbackBounded(abs: string, maxBytes: number): Buffer | null {
  const fd = readIo(() => fallbackOpen(abs), abs);
  try {
    readIo(() => assertRegularSingleLink(fd, abs), abs);
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let n = 0;
    while (n < buf.length) {
      const got = readIo(() => readSync(fd, buf, n, buf.length - n, null), abs);
      if (got === 0) break;
      n += got;
    }
    return n > maxBytes ? null : buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Internal representation only. The caller must independently authorize the read.
 * A legacy native binary cannot provide a bounded read and must not be substituted with JS. */
export function readNoteReviewText(abs: string):
  | ReturnType<typeof inspectNoteReviewText>
  | {
      kind: "unavailable";
      reason: "bounded_read_unavailable";
    } {
  let bytes: Buffer | null;
  if (nativeIo) {
    if (!nativeIo.safeReadNoteBounded)
      return { kind: "unavailable", reason: "bounded_read_unavailable" };
    try {
      const { path, pinned } = nativeOpen(abs);
      bytes = nativeIo.safeReadNoteBounded(path, MAX_REVIEW_TEXT_BYTES, pinned) ?? null;
    } catch (e) {
      mapNativeReadError(e, abs);
    }
  } else {
    bytes = readFallbackBounded(abs, MAX_REVIEW_TEXT_BYTES);
  }
  return bytes === null
    ? { kind: "unavailable", reason: "too_large" }
    : inspectNoteReviewText(bytes);
}

/** Binary read (attachments) with the same inode-aliasing guard as readNote. */
export function readFileChecked(abs: string): Buffer {
  if (nativeIo) {
    try {
      return nativeRead(nativeIo, abs);
    } catch (e) {
      mapNativeReadError(e, abs);
    }
  }
  const fd = readIo(() => fallbackOpen(abs), abs);
  try {
    readIo(() => assertRegularSingleLink(fd, abs), abs);
    return readIo(() => readFileSync(fd), abs);
  } finally {
    closeSync(fd);
  }
}
