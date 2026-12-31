// The read-only reader over a hosted board's database, on a file made here with the board engine's
// receipts table. The receipts and their hashes are the `chain` vector of the caravanserai spec
// (spec/vectors/receipts.json): each hash is the `prev` the board signed into the next receipt.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardKeyId } from "../src/auth/board-keys";
import { canonicalJson } from "../src/hash";
import { openBoardReceipts } from "../src/ledger/board-receipts";
import { sha256Hex } from "../src/provenance/store";
import {
  insertReceipt as insert,
  newBoardDb,
  randomSeed,
  signedReceipt,
} from "./board-receipts-fixture";
import { makeTempDir, rmTemp } from "./tmp";

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const OTHER_BOARD = "01J0000000000000000000000A";
const BODIES = [
  '{"board":"01JF3Q2Z8X5V7W9Y0A1B2C3D4E","committed_at":1797035468174,"envelope":"sha256:10ba9bc1c72cc57f512095929568d1c5fd23f5d80cf181f5f322a4d2cc97ac34","key":"ed25519:zAPCTV5vAV69GIXaxtYAJenPMbCOdWc4IRyiRnHQXdo","message_id":"m1","prev":"sha256:0000000000000000000000000000000000000000000000000000000000000000","sender":"alice","seq":1,"sig":"6OuTwfD_iD24flBI0dLvE45zKDj5XPaCxcz0q6B6J5yJaqljAqXcU0kNyZc4Yfxf4PO6msJI51ixNZoh4SklAw","v":1}',
  '{"board":"01JF3Q2Z8X5V7W9Y0A1B2C3D4E","card":{"generation":1,"id":"C1","lease_epoch":0},"committed_at":1797035469174,"envelope":"sha256:9198e934747e7cc2b8cdfc35ba3f5e1966213fd6dc96363d32524d5654308c23","key":"ed25519:zAPCTV5vAV69GIXaxtYAJenPMbCOdWc4IRyiRnHQXdo","message_id":"c1-create","prev":"sha256:f9def1d2f4b2a04440f38b0c72c8178fe92b54288c65d27a6d6b5eeed46f5f9d","sender":"alice","seq":2,"sig":"2mSgHpPCuxjhChjpagSjH0tt0fZa2DFYDGQ0HgjrmmNY4HoAly8rF9LoOxAwWOhBcnuQk7unCbsFr4nyIAmPBA","v":1}',
  '{"board":"01JF3Q2Z8X5V7W9Y0A1B2C3D4E","card":{"generation":2,"id":"C1","lease_epoch":1},"committed_at":1797035470174,"envelope":"sha256:2b7f59c1922ca9cebc15190e25981aafcf5401b86935871299eb5158135fd4a9","key":"ed25519:zAPCTV5vAV69GIXaxtYAJenPMbCOdWc4IRyiRnHQXdo","message_id":"c1-claim","prev":"sha256:ffd5c9cf88568eda06bf7b917ad58bd7336a6bfbfa2fe6368284d9eb3b2ba5c5","sender":"bob","seq":3,"sig":"nidkxU9rU0Ta6YX80qot6rLPLzkiBZGwlCLUjglAu89cEiVpZ4ZKEoT-0YHZ26fNr1fN5aO70XWLT66SnCnqDw","v":1}',
] as const;
const HASHES = [
  "sha256:f9def1d2f4b2a04440f38b0c72c8178fe92b54288c65d27a6d6b5eeed46f5f9d",
  "sha256:ffd5c9cf88568eda06bf7b917ad58bd7336a6bfbfa2fe6368284d9eb3b2ba5c5",
  "sha256:c39a2c24906c952f4379e44a33debb52e4abd3ee9143924e9f3b0b1c410f6b08",
] as const;

/** The seed that signed the vector: the SHA-256 of its label (spec/vectors/README.md), public on purpose. */
const SEED = new Uint8Array(createHash("sha256").update("caravanserai/1 test key board").digest());
const KEY = boardKeyId(SEED);
const NOT_RECORDED = "its last receipt is not the one the board recorded";
const NOT_SIGNED = "its last receipt is not signed with the board's key";

const dirs: string[] = [];
const open: { close?(): void }[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const o of open.splice(0)) o.close?.();
  for (const d of dirs.splice(0)) rmTemp(d);
});

function boardFile(): string {
  const dir = makeTempDir("obtc-board-receipts-");
  dirs.push(dir);
  return join(dir, `${BOARD}.sqlite`);
}

/** A board database holding the first `count` receipts, with the connection that wrote it open. */
async function board(count: number = BODIES.length) {
  const path = boardFile();
  const writer = await newBoardDb(path);
  open.push(writer);
  for (let i = 0; i < count; i++) insert(writer, i + 1, HASHES[i] as string, BODIES[i] as string);
  return { path, writer };
}

async function reader(path: string) {
  const receipts = await openBoardReceipts(path);
  if (receipts === undefined) throw new Error("no board file");
  open.push(receipts);
  return receipts;
}

/** Closes a reader before its test ends. `afterEach` must not close it again: node:sqlite throws on
 *  a second close. */
function closeNow(receipts: { close(): void }): void {
  open.splice(open.indexOf(receipts), 1);
  receipts.close();
}

/** The last receipt with some members changed, signed again, and its hash. */
function changed(members: Record<string, unknown>, seed = SEED) {
  const { sig: _sig, ...rest } = JSON.parse(BODIES[2]);
  return signedReceipt({ ...rest, ...members }, seed);
}

/** The same members and values, written in the opposite order. */
const otherOrder = (body: string) =>
  JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(body)).reverse()));

describe("reading a board's receipts", () => {
  it("gives the head and the hash at each seq as the board computed them", async () => {
    const { path } = await board();
    const receipts = await reader(path);
    expect(receipts.head(KEY)).toEqual({ seq: 3, hash: HASHES[2] });
    expect([1, 2, 3].map((seq) => receipts.recordAt(seq))).toEqual(
      HASHES.map((hash) => ({ hash })),
    );
    expect(receipts.recordAt(4)).toBe("missing");
  });

  it("gives the hash of the stored body when a body was changed, and no head", async () => {
    const { path, writer } = await board();
    const { body, hash } = changed({ sender: "carol" });
    writer.prepare("UPDATE receipts SET body = ? WHERE seq = 3").run(body);
    const receipts = await reader(path);
    expect(hash).not.toBe(HASHES[2]);
    expect(receipts.recordAt(3)).toEqual({ hash });
    expect(() => receipts.head(KEY)).toThrow(NOT_RECORDED);
  });

  it("does not take the hash column's word", async () => {
    const { path, writer } = await board();
    writer.prepare("UPDATE receipts SET hash = ? WHERE seq = 3").run(HASHES[0]);
    const receipts = await reader(path);
    expect(receipts.recordAt(3)).toEqual({ hash: HASHES[2] });
    expect(() => receipts.head(KEY)).toThrow(NOT_RECORDED);
  });

  it.each([
    ["another board", { board: OTHER_BOARD }],
    ["another seq", { seq: 2 }],
  ])("gives no head when the last receipt names %s", async (_what, members) => {
    const { path, writer } = await board();
    const { body, hash } = changed(members);
    writer.prepare("UPDATE receipts SET body = ?, hash = ? WHERE seq = 3").run(body, hash);
    const receipts = await reader(path);
    expect(receipts.recordAt(3)).toEqual({ hash });
    expect(() => receipts.head(KEY)).toThrow(NOT_RECORDED);
  });

  const other = randomSeed();
  const { sig, ...unsigned } = JSON.parse(BODIES[2]);
  const carol = { ...unsigned, sender: "carol" };
  it.each([
    ["is signed with another key", changed({}, other)],
    ["names the other key that signed it", changed({ key: boardKeyId(other) }, other)],
    ["has no signature", { ...changed({}), body: canonicalJson(unsigned) }],
    [
      "has the signature of other text",
      { ...changed(carol), body: canonicalJson({ ...carol, sig }) },
    ],
  ])("gives no head when the last receipt %s", async (_what, { body, hash }) => {
    const { path, writer } = await board();
    writer.prepare("UPDATE receipts SET body = ?, hash = ? WHERE seq = 3").run(body, hash);
    const receipts = await reader(path);
    expect(receipts.recordAt(3)).toEqual({ hash });
    expect(() => receipts.head(KEY)).toThrow(NOT_SIGNED);
  });

  it("takes the newest receipt by number", async () => {
    const { path, writer } = await board();
    const { body, hash } = changed({ seq: 10 });
    insert(writer, 10, hash, body);
    expect((await reader(path)).head(KEY)).toEqual({ seq: 10, hash });
  });

  it.each([
    ["0", 0],
    ["a negative number", -1],
    ["past the safe integers", 2 ** 53],
  ])("gives no head when the last receipt's seq is %s", async (_what, seq) => {
    const { path, writer } = await board(0);
    const { body, hash } = changed({ seq });
    // As text: node:sqlite does not bind a number past the safe integers as an integer.
    writer.exec(`INSERT INTO receipts (seq, hash, body) VALUES (${seq}, '${hash}', '${body}')`);
    const receipts = await reader(path);
    expect(() => receipts.head(KEY)).toThrow(NOT_RECORDED);
  });

  it.each([
    ["is not JSON", "not json"],
    ["is not an object", "null"],
    ["is an array", "[1]"],
    ["is the receipt in another member order", otherOrder(BODIES[2])],
    ["is nested too deeply to read", "[".repeat(200_000) + "]".repeat(200_000)],
  ])("reads a body that %s as changed, not as missing", async (_what, body) => {
    const { path, writer } = await board();
    // The hash column agrees with the text, so only the text itself can rule out a head.
    const hash = `sha256:${sha256Hex(body)}`;
    writer.prepare("UPDATE receipts SET body = ?, hash = ? WHERE seq = 3").run(body, hash);
    const receipts = await reader(path);
    expect(hash).not.toBe(HASHES[2]);
    expect(receipts.recordAt(3)).toEqual({ hash });
    expect(() => receipts.head(KEY)).toThrow(NOT_RECORDED);
  });

  it("gives no head for a board with no receipts", async () => {
    const { path } = await board(0);
    const receipts = await reader(path);
    expect(receipts.head(KEY)).toBeUndefined();
    expect(receipts.recordAt(1)).toBe("missing");
  });

  it("gives undefined for a file that does not exist, and does not create it", async () => {
    const path = boardFile();
    expect(await openBoardReceipts(path)).toBeUndefined();
    expect(existsSync(path)).toBe(false);
  });

  /** A board file whose last commits are only in its WAL, with no writer: closing a connection
   *  opened for writing would move them into the file. */
  async function danglingWal() {
    const { path: live } = await board();
    const path = boardFile();
    const suffixes = ["", "-wal"];
    for (const suffix of suffixes) copyFileSync(live + suffix, path + suffix);
    const contents = () =>
      suffixes.map((suffix) =>
        existsSync(path + suffix) ? sha256Hex(readFileSync(path + suffix, "base64")) : "missing",
      );
    return { path, contents };
  }

  it("changes no byte of a board whose last commits are still in its WAL", async () => {
    const { path, contents } = await danglingWal();
    const before = contents();
    const receipts = await reader(path);
    expect(receipts.head(KEY)).toEqual({ seq: 3, hash: HASHES[2] });
    closeNow(receipts);
    expect(contents()).toEqual(before);
  });

  it("fails, and changes no byte, when the file cannot be opened read only", async () => {
    const { path, contents } = await danglingWal();
    const before = contents();
    vi.stubEnv("RELIQUARY_TC_FORCE_READONLY_OPEN_THROW", "1");
    const opened = await openBoardReceipts(path).then(
      (receipts) => receipts?.close(),
      (e: Error) => e.message,
    );
    expect(contents()).toEqual(before);
    expect(opened).toMatch(/fallback refused/);
  });

  it("reads beside a board that has the file open in WAL mode, and sees its later commits", async () => {
    const { path, writer } = await board(2);
    expect(writer.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    const receipts = await reader(path);
    expect(receipts.head(KEY)).toEqual({ seq: 2, hash: HASHES[1] });
    insert(writer, 3, HASHES[2], BODIES[2]);
    expect(receipts.head(KEY)).toEqual({ seq: 3, hash: HASHES[2] });
    closeNow(receipts);
    writer.prepare("DELETE FROM receipts WHERE seq = 3").run();
    expect((await reader(path)).head(KEY)).toEqual({ seq: 2, hash: HASHES[1] });
  });
});
