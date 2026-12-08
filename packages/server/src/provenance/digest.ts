// Digests of the vault files a write names, for write provenance.
//
// Containment is the write path's own guard (`resolveVaultPathChecked`: lexical traversal plus a
// realpath check that refuses an in-vault symlink or symlinked ancestor pointing outside the
// vault), so a digest can never be used to probe a file the tools themselves could not touch.
// Anything it refuses is `unhashable`, never read.
//
// The check and the open are two syscalls, and `O_NOFOLLOW` only guards the LEAF: a directory
// swapped for a symlink between them would make `open` follow it. So after opening, the path is
// resolved and checked again and the opened fd must be the very file it names (same dev + ino);
// otherwise the answer is `unhashable` and nothing was hashed.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, type Stats, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { resolveVaultPathChecked } from "../vault/paths";
import { DIGEST_ABSENT, DIGEST_UNHASHABLE, type Digest } from "./types";

/** Largest file hashed; bigger is `unhashable` so one huge attachment cannot stall dispatch. */
export const MAX_HASH_BYTES = 256 * 1024 * 1024;

/**
 * Files up to this size are opened, read and closed without yielding. A note that stays open across
 * an await cannot be renamed over on Windows, which failed a concurrent atomic write with EPERM.
 * Larger files are streamed so one big attachment cannot stall dispatch; those keep that window.
 */
export const SYNC_HASH_BYTES = 8 * 1024 * 1024;

// Neither flag exists on Windows, where the constant is undefined at run time.
const optional: { O_NOFOLLOW?: number; O_NONBLOCK?: number } = constants;
const READ_FLAGS = constants.O_RDONLY | (optional.O_NOFOLLOW ?? 0);
// A FIFO with no writer blocks a plain open forever, and here that would stop the whole event loop.
// Non-blocking, the open returns and the descriptor check below refuses it as not a regular file.
const SYNC_READ_FLAGS = READ_FLAGS | (optional.O_NONBLOCK ?? 0);

/** True when the open file may be hashed: a regular, singly linked file that is the one `path` names. */
function vetted(st: Stats, named: Stats): boolean {
  // A hard link (nlink > 1) can alias a file outside the folder ACL; readNote refuses it, so a digest
  // must not read it either.
  if (!st.isFile() || st.nlink > 1 || st.size > MAX_HASH_BYTES) return false;
  return named.dev === st.dev && named.ino === st.ino;
}

const failed = (e: unknown): Digest => {
  const code = (e as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" ? DIGEST_ABSENT : DIGEST_UNHASHABLE;
};

/** The digest of a small file, with no await between open and close. `undefined`: too big, stream it. */
function digestInOneStep(root: string, path: string, abs: string): Digest | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(abs, SYNC_READ_FLAGS);
    const st = fstatSync(fd);
    if (!vetted(st, statSync(resolveVaultPathChecked(root, path).abs))) return DIGEST_UNHASHABLE;
    if (st.size > SYNC_HASH_BYTES) return undefined;
    const h = createHash("sha256");
    const buf = Buffer.allocUnsafe(Math.min(Math.max(st.size, 1), 1024 * 1024));
    for (let n = readSync(fd, buf); n > 0; n = readSync(fd, buf)) h.update(buf.subarray(0, n));
    return h.digest("hex");
  } catch (e) {
    return failed(e);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Test seam: runs between the containment check and the open (where a race would land). */
export interface DigestSeam {
  afterCheck?: (abs: string) => void | Promise<void>;
}

export async function digestUnder(
  root: string | undefined,
  path: string,
  seam?: DigestSeam,
): Promise<Digest> {
  if (root === undefined) return DIGEST_UNHASHABLE;
  let abs: string;
  try {
    abs = resolveVaultPathChecked(root, path).abs;
  } catch {
    return DIGEST_UNHASHABLE;
  }
  await seam?.afterCheck?.(abs);
  const small = digestInOneStep(root, path, abs);
  if (small !== undefined) return small;
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(abs, READ_FLAGS);
    const st = await fh.stat();
    if (!vetted(st, await stat(resolveVaultPathChecked(root, path).abs))) return DIGEST_UNHASHABLE;
    const h = createHash("sha256");
    for await (const chunk of fh.createReadStream({ autoClose: false })) h.update(chunk as Buffer);
    return h.digest("hex");
  } catch (e) {
    return failed(e);
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
