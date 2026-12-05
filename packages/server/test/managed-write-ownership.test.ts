import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { provisionCacheDb } from "../src/db/provision";
import {
  hasManagedReviewOwnership,
  installManagedWriteOwnership,
} from "../src/vault/managed-write-ownership";
import {
  ensureDirNoFollow,
  hardDelete,
  moveNoReplace,
  stageNoteWrite,
  writeNoteAtomic,
} from "../src/vault/notes-io";
import { persistGovernedNote } from "../src/vault/persist-note";
import { appendTrace } from "../src/workspace/sessions";
import { openMemoryDb } from "./helpers";

it("retains native mutation behavior while ownership is current and refuses mutation when unavailable", () => {
  const root = mkdtempSync(join(tmpdir(), "rtc-managed-write-"));
  try {
    const first = join(root, "first.md");
    const second = join(root, "second.md");
    let current = true;
    expect(hasManagedReviewOwnership(root)).toBe(false);
    installManagedWriteOwnership(root, () => current);
    expect(hasManagedReviewOwnership(root)).toBe(true);
    expect(hasManagedReviewOwnership(join(root, "other"))).toBe(false);
    writeNoteAtomic(first, "original");
    moveNoReplace(first, second);
    expect(readFileSync(second, "utf8")).toBe("original");
    current = false;
    expect(hasManagedReviewOwnership(root)).toBe(false);
    expect(() => writeNoteAtomic(second, "replacement")).toThrow(
      "managed write ownership unavailable",
    );
    expect(() => moveNoReplace(second, first)).toThrow("managed write ownership unavailable");
    expect(() => hardDelete(second)).toThrow("managed write ownership unavailable");
    expect(readFileSync(second, "utf8")).toBe("original");
    expect(existsSync(first)).toBe(false);
    const folder = join(root, "new-folder");
    expect(() => ensureDirNoFollow(folder)).toThrow("managed write ownership unavailable");
    expect(() => stageNoteWrite(first, "new", true)).toThrow("managed write ownership unavailable");
    expect(() => appendTrace(join(folder, "trace.jsonl"), { ts: 1 })).toThrow(
      "managed write ownership unavailable",
    );
    expect(existsSync(folder)).toBe(false);
    const db = openMemoryDb();
    try {
      provisionCacheDb(db);
      const markEffectCommitted = vi.fn();
      expect(() =>
        persistGovernedNote(
          db,
          { markEffectCommitted, snapshots: { enabled: true, retention: 5 } },
          {
            vaultId: "main",
            root,
            rel: "second.md",
            content: "replacement",
            op: "write_note",
            createDirs: false,
          },
        ),
      ).toThrow("managed write ownership unavailable");
      expect(markEffectCommitted).not.toHaveBeenCalled();
      expect(db.prepare("SELECT COUNT(*) AS n FROM note_snapshots").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
