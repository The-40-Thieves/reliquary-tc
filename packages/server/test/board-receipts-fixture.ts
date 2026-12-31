// Board databases made without the board host, which needs Bun: the engine's receipts table, filled
// with receipts signed the way a board signs them (caravanserai spec, section 8).
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { boardKeyId, boardKeyStore, signWithBoardSeed } from "../src/auth/board-keys";
import { authKeysDir } from "../src/auth/registry-markers";
import { boardsDir } from "../src/boards/paths";
import { openDatabase } from "../src/db/open";
import type { Database } from "../src/db/types";
import { canonicalJson } from "../src/hash";
import { sha256Hex } from "../src/provenance/store";

export const randomSeed = () => new Uint8Array(randomBytes(32));

/** A receipt of `members` signed with `seed`, as the board stores it, and its hash. */
export function signedReceipt(
  members: Record<string, unknown>,
  seed: Uint8Array,
): { body: string; hash: string } {
  const text = canonicalJson(members);
  const sig = signWithBoardSeed(seed, `caravanserai/1 receipt\n${text}`);
  return { body: canonicalJson({ ...members, sig }), hash: `sha256:${sha256Hex(text)}` };
}

export const insertReceipt = (db: Database, seq: number, hash: string, body: string) =>
  db.prepare("INSERT INTO receipts (seq, hash, body) VALUES (?, ?, ?)").run(seq, hash, body);

/** A new board database at `path`, and the connection that wrote it. */
export async function newBoardDb(path: string): Promise<Database> {
  const db = await openDatabase(path);
  db.exec(
    "CREATE TABLE receipts (seq INTEGER PRIMARY KEY, hash TEXT NOT NULL, body TEXT NOT NULL)",
  );
  return db;
}

/** Board `board` of a server with `config`: its key in the key directory and its database with
 *  `count` receipts. `write` opens the database for one change and closes it again. */
export async function deployBoard(
  config: Pick<ServerConfig, "cacheDir" | "boards">,
  board: string,
  count: number,
) {
  const seed = randomSeed();
  const keys = boardKeyStore(authKeysDir(config.cacheDir));
  keys.create(board, seed);
  mkdirSync(boardsDir(config), { recursive: true });
  const path = join(boardsDir(config), `${board}.sqlite`);
  let prev = `sha256:${"0".repeat(64)}`;
  let last = 0;
  const add = (db: Database, by: Uint8Array = seed) => {
    const seq = last + 1;
    const members = { v: 1, board, seq, sender: "alice", prev, key: boardKeyId(by) };
    const { body, hash } = signedReceipt(members, by);
    insertReceipt(db, seq, hash, body);
    prev = hash;
    last = seq;
  };
  const write = async (change: (db: Database) => void) => {
    const db = await openDatabase(path);
    try {
      change(db);
    } finally {
      db.close?.();
    }
  };
  const db = await newBoardDb(path);
  for (let i = 0; i < count; i++) add(db);
  db.close?.();
  return { path, keys, write, append: (by?: Uint8Array) => write((d) => add(d, by)) };
}
