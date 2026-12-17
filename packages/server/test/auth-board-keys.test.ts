// Board signing keys: one Ed25519 seed per coordination board, kept beside the registry's keys under
// the same file trust, but never a registry key. A board key signs the board's receipts for as long
// as the board exists, so nothing rotates it, it is never published in the JWKS, and no token can
// name it.
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BOARD_KEY_FILE_PREFIX, boardKeyId, boardKeyStore } from "../src/auth/board-keys";
import { KeyFileError } from "../src/auth/key-files";
import { authKeysDir, createAuthRegistry, registryInitState } from "../src/auth/registry";
import { generateSigningKey } from "../src/auth/signing-keys";
import { provisionAuthDb } from "../src/db/provision";
import { openMemoryDb } from "./helpers";
import { makeTempDir, rmTemp } from "./tmp";

const BOARD = "01JF0000000000000000000000";
const OTHER = "01JF0000000000000000000001";
const posix = process.platform !== "win32";
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmTemp(d);
});

function keysDir(): string {
  const dir = makeTempDir("auth-board-keys-");
  dirs.push(dir);
  return authKeysDir(dir);
}

const seed = (fill: number) => new Uint8Array(32).fill(fill);

describe("boardKeyStore", () => {
  it("keeps a board's seed across restarts", () => {
    const dir = keysDir();
    boardKeyStore(dir).create(BOARD, seed(7));
    expect(boardKeyStore(dir).load(BOARD)).toEqual(seed(7));
  });

  it("refuses to replace a board's seed", () => {
    const dir = keysDir();
    const store = boardKeyStore(dir);
    store.create(BOARD, seed(1));
    expect(() => store.create(BOARD, seed(2))).toThrow(/already has a signing key/);
    expect(store.load(BOARD)).toEqual(seed(1));
  });

  it("has no seed for a board it never stored", () => {
    const dir = keysDir();
    const store = boardKeyStore(dir);
    expect(store.load(BOARD)).toBeUndefined();
    store.create(BOARD, seed(3));
    expect(store.load(OTHER)).toBeUndefined();
  });

  it("removes a board's seed, and removing a missing one does nothing", () => {
    const dir = keysDir();
    const store = boardKeyStore(dir);
    store.create(BOARD, seed(4));
    store.remove(BOARD);
    expect(store.load(BOARD)).toBeUndefined();
    expect(existsSync(join(dir, `${BOARD_KEY_FILE_PREFIX}${BOARD}.key`))).toBe(false);
    expect(() => store.remove(BOARD)).not.toThrow();
  });

  it("stores the seed as an owner-only file named for the board", () => {
    const dir = keysDir();
    boardKeyStore(dir).create(BOARD, seed(5));
    const file = join(dir, `${BOARD_KEY_FILE_PREFIX}${BOARD}.key`);
    expect(existsSync(file)).toBe(true);
    if (posix) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it("refuses a board id that is not a ULID", () => {
    const store = boardKeyStore(keysDir());
    for (const bad of ["../escape", "01jf0000000000000000000000", "", `${BOARD}/x`]) {
      expect(() => store.create(bad, seed(6))).toThrow(/not a ULID/);
      expect(() => store.load(bad)).toThrow(/not a ULID/);
      expect(() => store.remove(bad)).toThrow(/not a ULID/);
    }
  });

  it("refuses a seed that is not 32 bytes", () => {
    const store = boardKeyStore(keysDir());
    expect(() => store.create(BOARD, new Uint8Array(31))).toThrow(/32 bytes/);
    expect(store.load(BOARD)).toBeUndefined();
  });

  it("refuses a key file that does not hold a seed", () => {
    const dir = keysDir();
    const store = boardKeyStore(dir);
    store.create(BOARD, seed(8));
    writeFileSync(join(dir, `${BOARD_KEY_FILE_PREFIX}${BOARD}.key`), "not a seed\n", {
      mode: 0o600,
    });
    const err = (() => {
      try {
        store.load(BOARD);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(KeyFileError);
    expect((err as KeyFileError).reason).toBe("corrupt");
  });
});

describe("boardKeyId", () => {
  it("is the seed's Ed25519 public key in the board's key id form", () => {
    // RFC 8032 section 7.1, test 1.
    const rfcSeed = Buffer.from(
      "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
      "hex",
    );
    expect(boardKeyId(rfcSeed)).toBe("ed25519:11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo");
  });
});

describe("board keys and the auth registry", () => {
  it("do not mark the registry as initialised", () => {
    const dir = keysDir();
    boardKeyStore(dir).create(BOARD, seed(9));
    expect(registryInitState(dir)).toEqual({ keys: false, asKeys: false, tokens: false });
  });

  it("are not published, not accepted for tokens, and survive a key rotation", async () => {
    const dir = keysDir();
    const db = openMemoryDb();
    provisionAuthDb(db);
    const registry = createAuthRegistry(db, { keysDir: dir });
    const store = boardKeyStore(dir);
    store.create(BOARD, seed(10));
    const kid = boardKeyId(seed(10));
    const x = kid.slice("ed25519:".length);

    for (const purpose of ["mint", "as"] as const) {
      await registry.rotateKey({
        purpose,
        alg: "EdDSA",
        generated: await generateSigningKey("EdDSA"),
        graceSeconds: 0,
      });
    }

    expect(store.load(BOARD)).toEqual(seed(10));
    expect(registry.publicJwks().keys.map((k) => k.x)).not.toContain(x);
    expect(registry.listKeys().map((k) => k.kid)).not.toContain(kid);
    expect(registry.hasKey(kid)).toBe(false);
    expect(registry.hasKey(`${BOARD_KEY_FILE_PREFIX}${BOARD}`)).toBe(false);
  });
});
