// Signing keys for agent coordination boards: one Ed25519 seed per board, in
// `<cacheDir>/auth-keys/board-<board>.key`, read and written under the same file trust as the
// registry's keys (key-files.ts).
//
// A board key is deliberately not a registry key purpose. It signs every receipt its board issues,
// and those receipts must verify for as long as the board exists, so it is never rotated or
// retired. It is not a token key either: it has no row in auth.db, so the token verifier cannot
// resolve it and the JWKS never publishes it. `registryInitState` ignores these files, so a board
// key alone never makes a missing auth.db look lost.
//
// The store has the shape the board host takes as its key store (create, load, remove): the host
// keeps signing locally and a board can still move to another home with its sealed seed.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  createKeyFile,
  ensureKeysDir,
  existsNoFollow,
  KeyFileError,
  keysDirProblem,
  readKeyFile,
} from "./key-files";
import { BOARD_KEY_FILE_PREFIX } from "./registry-markers";

export { BOARD_KEY_FILE_PREFIX };

/** A board id is a ULID (Crockford base32, 26 characters), which also keeps it a safe file name. */
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const SEED_HEX = /^[0-9a-f]{64}$/;
/** The DER prefix of a PKCS#8 Ed25519 private key; the 32-byte seed follows it. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Storage for board signing seeds, in the shape the board host takes as its key store. */
export interface BoardKeyStore {
  /** Store a board's new seed. Refuses a board that already has one: replacing it would stop the
   *  board's earlier receipts from verifying. */
  create(board: string, seed: Uint8Array): void;
  /** The board's seed, or undefined when it has none. Throws `KeyFileError` for a file that fails
   *  the trust check or does not hold a seed. */
  load(board: string): Uint8Array | undefined;
  /** Delete the board's seed; nothing happens when it has none. */
  remove(board: string): void;
}

function checkBoard(board: string): void {
  if (!ULID.test(board)) throw new Error(`board id ${JSON.stringify(board)} is not a ULID`);
}

/** Delete a board key file, if there is one. `keysDir` is checked first: a symlink in its place
 *  is refused, never followed to delete a file of the same name wherever it points. */
function unlinkKeyFile(keysDir: string, file: string): void {
  const problem = keysDirProblem(keysDir);
  if (problem !== undefined) throw new KeyFileError(problem, undefined, "not-regular");
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- keysDir (checked above) joined with a ULID-checked board id: one plain file name in the keys directory.
    unlinkSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/** Board seeds kept in `keysDir`, the registry's `auth-keys` directory. */
export function boardKeyStore(keysDir: string): BoardKeyStore {
  const path = (board: string) => {
    checkBoard(board);
    return join(keysDir, `${BOARD_KEY_FILE_PREFIX}${board}.key`);
  };
  return {
    create(board, seed) {
      const file = path(board);
      if (seed.length !== 32) throw new Error("a board seed must be 32 bytes");
      ensureKeysDir(keysDir, { create: true });
      const taken = () => new Error(`board ${board} already has a signing key`);
      if (existsNoFollow(file)) throw taken();
      try {
        createKeyFile(file, `${Buffer.from(seed).toString("hex")}\n`);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST")
          throw Object.assign(taken(), { cause: e });
        // The file was absent a moment ago, so a file there now is this call's partial write:
        // remove it, or the board could never be created again and `load` would call it corrupt.
        unlinkKeyFile(keysDir, file);
        throw e;
      }
    },
    load(board) {
      const file = path(board);
      if (!existsNoFollow(file)) return undefined;
      const text = readKeyFile(file);
      if (!SEED_HEX.test(text)) {
        throw new KeyFileError(`${file} does not hold a board seed`, undefined, "corrupt");
      }
      return new Uint8Array(Buffer.from(text, "hex"));
    },
    remove(board) {
      unlinkKeyFile(keysDir, path(board));
    },
  };
}

/** The board's key id: `ed25519:` and the base64url public key of `seed`. */
export function boardKeyId(seed: Uint8Array): string {
  if (seed.length !== 32) throw new Error("a board seed must be 32 bytes");
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const { x } = createPublicKey(privateKey).export({ format: "jwk" });
  return `ed25519:${x}`;
}
