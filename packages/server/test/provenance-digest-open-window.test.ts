// A digest must not keep the note open across an await. On Windows a file that is open cannot be
// renamed over, so a digest still reading the note made a concurrent atomic write fail with EPERM
// after the write had already been admitted.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { digestUnder, SYNC_HASH_BYTES } from "../src/provenance/digest";
import { makeTempDir, rmTemp } from "./tmp";

const root = makeTempDir("obtc-digest-window-");
afterAll(() => rmTemp(root));

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Replaces the note the way the atomic writer does, once per event-loop turn, while `pending` runs. */
async function replaceWhile(pending: Promise<unknown>, abs: string, versions: string[]) {
  let settled = false;
  void pending.finally(() => {
    settled = true;
  });
  for (const version of versions) {
    if (settled) break;
    const tmp = `${abs}.tmp`;
    writeFileSync(tmp, version);
    renameSync(tmp, abs);
    await turn();
  }
}

describe("digestUnder: the note is not held open across an await", () => {
  it("lets an atomic replace land at every turn while a digest is in flight", async () => {
    const abs = join(root, "note.md");
    const versions = Array.from({ length: 40 }, (_, i) => `version ${i}\n`.repeat(2000));
    writeFileSync(abs, "original\n".repeat(2000));
    const seen = new Set([sha(readFileSync(abs)), ...versions.map(sha)]);

    const pending = digestUnder(root, "note.md");
    await replaceWhile(pending, abs, versions);

    // Whichever complete version the digest read, it is one that was really on disk.
    expect(seen.has(await pending)).toBe(true);
  });

  // A FIFO with no writer blocks a plain open. Opened that way without yielding, it would stop
  // every other request, so the open must return and the file-type check must refuse it.
  it.skipIf(process.platform === "win32")(
    "refuses a FIFO without waiting for a writer",
    async () => {
      execFileSync("mkfifo", [join(root, "pipe.md")]);
      let ticked = false;
      const timer = setTimeout(() => {
        ticked = true;
      }, 0);
      expect(await digestUnder(root, "pipe.md")).toBe("unhashable");
      await turn();
      clearTimeout(timer);
      expect(ticked).toBe(true);
    },
  );

  it("hashes a file at the in-memory bound the same as a larger, streamed one", async () => {
    const small = Buffer.alloc(SYNC_HASH_BYTES, 0x61);
    const large = Buffer.alloc(SYNC_HASH_BYTES + 1, 0x62);
    writeFileSync(join(root, "small.bin"), small);
    writeFileSync(join(root, "large.bin"), large);
    expect(await digestUnder(root, "small.bin")).toBe(sha(small));
    expect(await digestUnder(root, "large.bin")).toBe(sha(large));
  });
});
