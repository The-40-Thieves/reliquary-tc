import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provisionCacheDb } from "../src/db/provision";
import * as notesIo from "../src/vault/notes-io";
import { readNoteReviewText } from "../src/vault/notes-io";
import { contentHash } from "../src/vault/paths";
import { captureExactNoteReplacement, persistGovernedNote } from "../src/vault/persist-note";
import { MAX_REVIEW_TEXT_BYTES } from "../src/vault/review-text";
import { listSnapshots, readSnapshot } from "../src/vault/snapshots";
import { openMemoryDb } from "./helpers";
import { makeTempDir, rmTemp } from "./tmp";

describe("exact governed replacement precondition", () => {
  let root: string;
  let db: ReturnType<typeof openMemoryDb>;
  const before = "\uFEFF# Café\r\nOriginal \t\n";
  const after = "# Café\nUpdated \t";
  const markEffectCommitted = vi.fn();
  const reindex = vi.fn();

  beforeEach(() => {
    root = realpathSync(makeTempDir("exact-replacement-"));
    db = openMemoryDb();
    provisionCacheDb(db);
    writeFileSync(join(root, "agenda.md"), before);
    markEffectCommitted.mockClear();
    reindex.mockClear();
  });
  afterEach(() => {
    db.close();
    rmTemp(root);
  });

  function params(content = after) {
    return {
      vaultId: "main",
      root,
      rel: "agenda.md",
      content,
      op: "write_note",
      createDirs: false,
      expectedExactReplacement: { vaultId: "main", root, rel: "agenda.md", before, after },
    };
  }

  function deps() {
    return { markEffectCommitted, reindex, snapshots: { enabled: true, retention: 5 } };
  }

  function expectNoEffects(current: string) {
    expect(readFileSync(join(root, "agenda.md"))).toEqual(Buffer.from(current));
    expect(markEffectCommitted).not.toHaveBeenCalled();
    expect(reindex).not.toHaveBeenCalled();
    expect(db.prepare("SELECT COUNT(*) AS n FROM note_snapshots").get()).toEqual({ n: 0 });
  }

  it("refuses an ordinary revision since review before any persistent effect", () => {
    const current = "# Café\nOriginal\n";
    writeFileSync(join(root, "agenda.md"), current);
    expect(() => persistGovernedNote(db, deps(), params())).toThrow(
      "reviewed replacement no longer matches",
    );
    expectNoEffects(current);
  });

  it("writes exactly the current reviewed replacement through the existing snapshot path", () => {
    expect(readNoteReviewText(join(root, "agenda.md"))).toMatchObject({
      kind: "text",
      text: before,
    });
    persistGovernedNote(db, deps(), params());
    expect(readFileSync(join(root, "agenda.md"))).toEqual(Buffer.from(after));
    expect(markEffectCommitted).toHaveBeenCalledOnce();
    expect(reindex).toHaveBeenCalledWith("main", "agenda.md", after);
    expect(db.prepare("SELECT COUNT(*) AS n FROM note_snapshots").get()).toEqual({ n: 1 });
    const snapshot = listSnapshots(db, "main", "agenda.md", 1)[0];
    if (!snapshot) throw new Error("expected recovery snapshot");
    expect(readSnapshot(db, "main", snapshot.id)?.content).toBe(before);
  });

  it("reports uncertainty when the post-write bounded read is unavailable", () => {
    const path = join(root, "agenda.md");
    const read = vi
      .spyOn(notesIo, "readNoteReviewText")
      .mockReturnValueOnce(readNoteReviewText(path))
      .mockReturnValueOnce({ kind: "unavailable", reason: "bounded_read_unavailable" });
    try {
      expect(() => persistGovernedNote(db, deps(), params())).toThrow(
        "reviewed replacement outcome uncertain",
      );
      expect(readFileSync(path, "utf8")).toBe(after);
      expect(markEffectCommitted).toHaveBeenCalledOnce();
      expect(reindex).not.toHaveBeenCalled();
      expect(db.prepare("SELECT COUNT(*) AS n FROM note_snapshots").get()).toEqual({ n: 1 });
    } finally {
      read.mockRestore();
    }
  });

  it("captures a complete immutable replacement for the ordinary current version without effects", () => {
    const requested = params();
    const captured = captureExactNoteReplacement({
      ...requested,
      expectedBefore: contentHash(before),
    });
    expect(captured).toEqual(requested.expectedExactReplacement);
    expect(Object.isFrozen(captured)).toBe(true);
    expectNoEffects(before);
    if (!captured) throw new Error("expected complete replacement");
    persistGovernedNote(db, deps(), { ...requested, expectedExactReplacement: captured });
    expect(readFileSync(join(root, "agenda.md"))).toEqual(Buffer.from(after));
    expect(reindex).toHaveBeenCalledWith("main", "agenda.md", after);
  });

  it("does not capture a replacement for an outdated ordinary version", () => {
    const current = "# Updated meeting agenda\n";
    writeFileSync(join(root, "agenda.md"), current);
    expect(
      captureExactNoteReplacement({ ...params(), expectedBefore: contentHash(before) }),
    ).toBeUndefined();
    expectNoEffects(current);
  });

  it("does not capture a missing note or create it", () => {
    const path = join(root, "agenda.md");
    unlinkSync(path);
    expect(
      captureExactNoteReplacement({ ...params(), expectedBefore: contentHash(before) }),
    ).toBeUndefined();
    expect(existsSync(path)).toBe(false);
    expect(markEffectCommitted).not.toHaveBeenCalled();
    expect(reindex).not.toHaveBeenCalled();
  });

  it.each(["a".repeat(MAX_REVIEW_TEXT_BYTES + 1), "Agenda \uD800"])(
    "does not capture unsupported replacement text",
    (content) => {
      expect(
        captureExactNoteReplacement({ ...params(content), expectedBefore: contentHash(before) }),
      ).toBeUndefined();
      expectNoEffects(before);
    },
  );

  it("refuses a different proposed replacement without side effects", () => {
    expect(() => persistGovernedNote(db, deps(), params("Different agenda\n"))).toThrow(
      "reviewed replacement no longer matches",
    );
    expectNoEffects(before);
  });

  it("checks the replacement after current memory-defense processing", () => {
    const proposed = ["4242", "4242", "4242", "4242"].join(" ");
    const policy = { ...deps(), memoryDefense: { mode: "redact" as const, pii: true } };
    const requested = params(proposed);
    requested.expectedExactReplacement.after = proposed;
    expect(() => persistGovernedNote(db, policy, requested)).toThrow(
      "reviewed replacement no longer matches",
    );
    expectNoEffects(before);
    requested.expectedExactReplacement.after = "[REDACTED]";
    persistGovernedNote(db, policy, requested);
    expect(readFileSync(join(root, "agenda.md"), "utf8")).toBe("[REDACTED]");
    expect(reindex).toHaveBeenCalledWith("main", "agenda.md", "[REDACTED]");
  });

  it.each(["vaultId", "root", "rel"] as const)("binds the reviewed %s", (field) => {
    const requested = params();
    requested.expectedExactReplacement[field] = "different";
    expect(() => persistGovernedNote(db, deps(), requested)).toThrow(
      "reviewed replacement no longer matches",
    );
    expectNoEffects(before);
  });

  it("does not turn a reviewed replacement into a create", () => {
    const path = join(root, "agenda.md");
    unlinkSync(path);
    expect(() => persistGovernedNote(db, deps(), params())).toThrow(
      "reviewed replacement no longer matches",
    );
    expect(existsSync(path)).toBe(false);
    expect(markEffectCommitted).not.toHaveBeenCalled();
    expect(reindex).not.toHaveBeenCalled();
  });

  it("keeps the ordinary expected-version requirement in addition to the exact precondition", () => {
    expect(() =>
      persistGovernedNote(db, deps(), { ...params(), expectedBefore: "previous version" }),
    ).toThrow("note changed before persistence");
    expectNoEffects(before);
  });

  it("refuses a replacement exceeding the bounded review limit", () => {
    const content = "a".repeat(MAX_REVIEW_TEXT_BYTES + 1);
    const requested = params(content);
    requested.expectedExactReplacement.after = content;
    expect(() => persistGovernedNote(db, deps(), requested)).toThrow(
      "reviewed replacement no longer matches",
    );
    expectNoEffects(before);
  });

  it("accepts the exact reviewed empty replacement", () => {
    const requested = params("");
    requested.expectedExactReplacement.after = "";
    persistGovernedNote(db, deps(), requested);
    expect(readFileSync(join(root, "agenda.md"))).toEqual(Buffer.alloc(0));
    expect(reindex).toHaveBeenCalledWith("main", "agenda.md", "");
  });

  it("refuses text whose UTF-8 encoding would change the reviewed string", () => {
    const content = "Agenda \uD800";
    const requested = params(content);
    requested.expectedExactReplacement.after = content;
    expect(() => persistGovernedNote(db, deps(), requested)).toThrow(
      "reviewed replacement no longer matches",
    );
    expectNoEffects(before);
  });
});
