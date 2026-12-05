import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_REVIEW_TEXT_BYTES } from "../src/vault/review-text";
import { type Backend, loadNotesIo } from "./write-io-backends";

describe.each<Backend>(["js", "native"])("note review I/O (%s)", (backend) => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "rtc-review-io-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("preserves the exact bytes of a bounded note", async ({ skip }) => {
    const io = await loadNotesIo(backend);
    if (!io) return skip();
    const path = join(root, "agenda.md");
    const bytes = Buffer.from("\uFEFF# Café\r\nItem \t\n", "utf8");
    writeFileSync(path, bytes);
    const review = io.readNoteReviewText(path);
    expect(review).toMatchObject({ kind: "text", summary: { bytes: bytes.length } });
    if (review.kind !== "text") throw new Error("expected complete review text");
    expect(Buffer.from(review.text, "utf8")).toEqual(bytes);
  });

  it("returns unavailable for text beyond the review limit", async ({ skip }) => {
    const io = await loadNotesIo(backend);
    if (!io) return skip();
    const path = join(root, "agenda.md");
    writeFileSync(path, Buffer.alloc(MAX_REVIEW_TEXT_BYTES, "a"));
    expect(io.readNoteReviewText(path)).toMatchObject({
      kind: "text",
      summary: { bytes: MAX_REVIEW_TEXT_BYTES },
    });
    writeFileSync(path, Buffer.alloc(MAX_REVIEW_TEXT_BYTES + 1, "a"));
    expect(io.readNoteReviewText(path)).toEqual({ kind: "unavailable", reason: "too_large" });
  });

  it("refuses invalid UTF-8 instead of displaying replacement characters", async ({ skip }) => {
    const io = await loadNotesIo(backend);
    if (!io) return skip();
    const path = join(root, "agenda.md");
    writeFileSync(path, Uint8Array.of(0xc3, 0x28));
    expect(io.readNoteReviewText(path)).toEqual({ kind: "unavailable", reason: "invalid_utf8" });
  });
});

it("leaves ordinary note reading intact when an older native binary has no bounded read", async () => {
  const legacyRead = vi.fn(() => Buffer.from("Ordinary note\n"));
  vi.resetModules();
  vi.doMock("../src/vault/native-io", () => ({
    nativeIo: { safeReadNote: legacyRead },
    nativeOpen: (path: string) => ({ path }),
  }));
  try {
    const io = await import("../src/vault/note-read-io");
    expect(io.readNoteReviewText("agenda.md")).toEqual({
      kind: "unavailable",
      reason: "bounded_read_unavailable",
    });
    expect(legacyRead).not.toHaveBeenCalled();
    expect(io.readNote("agenda.md").raw).toBe("Ordinary note\n");
    expect(legacyRead).toHaveBeenCalledTimes(1);
  } finally {
    vi.doUnmock("../src/vault/native-io");
    vi.resetModules();
  }
});
