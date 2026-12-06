import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { provisionCacheDb } from "../src/db/provision";
import { contentHash } from "../src/vault/paths";
import { persistGovernedNote } from "../src/vault/persist-note";
import { openMemoryDb } from "./helpers";
import { makeTempDir, rmTemp } from "./tmp";

it("refuses a stale expected note version before snapshot or write side effects", () => {
  const root = makeTempDir("governed-version-");
  const target = join(root, "agenda.md");
  const db = openMemoryDb();
  try {
    provisionCacheDb(db);
    writeFileSync(target, "Original agenda\n");
    const expectedBefore = contentHash("Original agenda\n");
    writeFileSync(target, "Revised agenda\n");
    const markEffectCommitted = vi.fn();
    const reindex = vi.fn();
    expect(() =>
      persistGovernedNote(
        db,
        { markEffectCommitted, reindex, snapshots: { enabled: true, retention: 5 } },
        {
          vaultId: "main",
          root,
          rel: "agenda.md",
          content: "Proposed agenda\n",
          op: "write_note",
          createDirs: false,
          expectedBefore,
        },
      ),
    ).toThrow("note changed before persistence");
    expect(readFileSync(target, "utf8")).toBe("Revised agenda\n");
    expect(markEffectCommitted).not.toHaveBeenCalled();
    expect(reindex).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS n FROM note_snapshots").get()).toEqual({ n: 0 });
    persistGovernedNote(
      db,
      { markEffectCommitted, reindex, snapshots: { enabled: true, retention: 5 } },
      {
        vaultId: "main",
        root,
        rel: "agenda.md",
        content: "Proposed agenda\n",
        op: "write_note",
        createDirs: false,
        expectedBefore: contentHash("Revised agenda\n"),
      },
    );
    expect(readFileSync(target, "utf8")).toBe("Proposed agenda\n");
    expect(markEffectCommitted).toHaveBeenCalledOnce();
    expect(reindex).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT COUNT(*) AS n FROM note_snapshots").get()).toEqual({ n: 1 });
  } finally {
    db.close();
    rmTemp(root);
  }
});
