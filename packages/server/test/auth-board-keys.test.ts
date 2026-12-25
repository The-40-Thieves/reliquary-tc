// Board signing keys: one Ed25519 seed per coordination board, kept beside the registry's keys under
// the same file trust, but never a registry key. A board key signs the board's receipts for as long
// as the board exists, so nothing rotates it, it is never published in the JWKS, and no token can
// name it.
import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// A write that fails after the key file was created: the real createKeyFile runs, then the
// failure is thrown, as an fsync error on a full disk would be.
const failAfterCreate = vi.hoisted(() => ({ on: false }));
vi.mock("../src/auth/key-files", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/auth/key-files")>();
  return {
    ...real,
    createKeyFile(path: string, contents: string) {
      real.createKeyFile(path, failAfterCreate.on ? contents.slice(0, 5) : contents);
      if (failAfterCreate.on)
        throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
    },
  };
});

import {
  BOARD_KEY_FILE_PREFIX,
  boardKeyId,
  boardKeyStore,
  hostKeyStore,
} from "../src/auth/board-keys";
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

  it("leaves no key file behind when writing the seed fails, so the board can be created again", () => {
    const dir = keysDir();
    const store = boardKeyStore(dir);
    failAfterCreate.on = true;
    try {
      expect(() => store.create(BOARD, seed(11))).toThrow(/ENOSPC/);
    } finally {
      failAfterCreate.on = false;
    }
    expect(existsSync(join(dir, `${BOARD_KEY_FILE_PREFIX}${BOARD}.key`))).toBe(false);
    store.create(BOARD, seed(12));
    expect(store.load(BOARD)).toEqual(seed(12));
  });

  it.skipIf(!posix)("refuses to remove through a symlinked keys directory", () => {
    const root = makeTempDir("auth-board-keys-link-");
    dirs.push(root);
    const target = join(root, "elsewhere");
    mkdirSync(target, { mode: 0o700 });
    const victim = join(target, `${BOARD_KEY_FILE_PREFIX}${BOARD}.key`);
    writeFileSync(victim, "keep me\n", { mode: 0o600 });
    const link = join(root, "auth-keys");
    symlinkSync(target, link, "dir");

    expect(() => boardKeyStore(link).remove(BOARD)).toThrow(/symlink/);
    expect(existsSync(victim)).toBe(true);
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

describe("hostKeyStore", () => {
  class PartialKey extends Error {}
  const loadError = (dir: string) => {
    try {
      hostKeyStore(boardKeyStore(dir), PartialKey).load(BOARD);
    } catch (e) {
      return e as Error;
    }
    return undefined;
  };
  const file = (dir: string) => join(dir, `${BOARD_KEY_FILE_PREFIX}${BOARD}.key`);

  it.each(["", "ab12"])("reports a key cut short (%j) as the host's PartialKey", (text) => {
    const dir = keysDir();
    boardKeyStore(dir).create(BOARD, seed(1));
    writeFileSync(file(dir), text, { mode: 0o600 });
    const err = loadError(dir);
    expect(err).toBeInstanceOf(PartialKey);
    expect(err?.cause).toBeInstanceOf(KeyFileError);
  });

  // The host deletes a partial key, so a file refused for any other reason must not look like one.
  it.skipIf(!posix)("does not report a key file others can read as partial", () => {
    const dir = keysDir();
    boardKeyStore(dir).create(BOARD, seed(1));
    writeFileSync(file(dir), "ab12");
    chmodSync(file(dir), 0o644);
    const err = loadError(dir);
    expect(err).toBeInstanceOf(KeyFileError);
    expect((err as KeyFileError).reason).toBe("exposed");
  });

  it("stores, loads and removes through the store it wraps", () => {
    const dir = keysDir();
    const store = hostKeyStore(boardKeyStore(dir), PartialKey);
    expect(store.load(BOARD)).toBeUndefined();
    store.create(BOARD, seed(2));
    expect(boardKeyStore(dir).load(BOARD)).toEqual(seed(2));
    expect(store.load(BOARD)).toEqual(seed(2));
    store.remove(BOARD);
    expect(existsSync(file(dir))).toBe(false);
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
