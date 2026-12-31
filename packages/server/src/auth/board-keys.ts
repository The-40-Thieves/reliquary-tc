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
import { createPrivateKey, createPublicKey, type KeyObject, sign, verify } from "node:crypto";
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

/**
 * `store` as the board host takes it: a key file that is empty or does not hold a seed is thrown as
 * the host's own `PartialKey`, which is what a crash during `create` leaves. The host deletes such a
 * key when it cleans up an import that crash cut short, so the import can be repeated. A file refused
 * for any other reason (its mode, its owner, a symlink) keeps its `KeyFileError`, and is not deleted.
 * `PartialKey` is passed in because the board package's host module loads only under Bun.
 */
export function hostKeyStore(
  store: BoardKeyStore,
  PartialKey: new (message: string, options?: ErrorOptions) => Error,
): BoardKeyStore {
  return {
    create: (board, seed) => {
      store.create(board, seed);
    },
    load(board) {
      try {
        return store.load(board);
      } catch (e) {
        if (e instanceof KeyFileError && (e.reason === "empty" || e.reason === "corrupt"))
          throw new PartialKey(e.message, { cause: e });
        throw e;
      }
    },
    remove: (board) => {
      store.remove(board);
    },
  };
}

function boardPrivateKey(seed: Uint8Array): KeyObject {
  if (seed.length !== 32) throw new Error("a board seed must be 32 bytes");
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

/** The board's key id: `ed25519:` and the base64url public key of `seed`. */
export function boardKeyId(seed: Uint8Array): string {
  const { x } = createPublicKey(boardPrivateKey(seed)).export({ format: "jwk" });
  return `ed25519:${x}`;
}

/** base64url Ed25519 signature of `message` (UTF-8) under the board's seed. */
export function signWithBoardSeed(seed: Uint8Array, message: string): string {
  return sign(null, Buffer.from(message, "utf8"), boardPrivateKey(seed)).toString("base64url");
}

/** The bytes `s` spells, only when it is their one canonical unpadded base64url spelling: the
 *  decoder ignores a last character's unused low bits, so several strings decode alike. */
function canonicalBase64url(s: string, bytes: number): Buffer | undefined {
  const b = Buffer.from(s, "base64url");
  return b.length === bytes && b.toString("base64url") === s ? b : undefined;
}

/** True iff `sig` is a valid signature of `message` under the public key `kid` names
 *  (`ed25519:<base64url>`). Both must be spelled canonically, so one key has one id and one
 *  signature one string. Never throws. Which key a board signs with is the caller's to check. */
export function verifyBoardSignature(kid: string, message: string, sig: string): boolean {
  const m = /^ed25519:([A-Za-z0-9_-]{43})$/.exec(kid);
  const x = m?.[1];
  if (x === undefined || canonicalBase64url(x, 32) === undefined) return false;
  const signature = canonicalBase64url(sig, 64);
  if (signature === undefined) return false;
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
    return verify(null, Buffer.from(message, "utf8"), key, signature);
  } catch {
    return false;
  }
}
