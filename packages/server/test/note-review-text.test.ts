import { describe, expect, it } from "vitest";
import { inspectNoteReviewText, MAX_REVIEW_TEXT_BYTES } from "../src/vault/review-text";

describe("bounded note review text", () => {
  it("preserves BOM, mixed line endings and trailing whitespace exactly", () => {
    const bytes = Buffer.from("\uFEFF# Café\r\nItem \t\nEnd\r", "utf8");
    const result = inspectNoteReviewText(bytes);
    expect(result.kind).toBe("text");
    if (result.kind !== "text") throw new Error("expected review text");
    expect(result.summary).toEqual({
      bytes: 23,
      hasBom: true,
      lineEndings: { crlf: 1, lf: 1, cr: 1 },
      finalLineEnding: "cr",
      displayFlags: {
        mixedLineEndings: true,
        bidiControl: false,
        formatControl: false,
        otherControl: false,
      },
    });
    expect(Buffer.from(result.text, "utf8")).toEqual(bytes);
  });

  it("does not normalize Unicode or remove the final newline", () => {
    const composed = inspectNoteReviewText(Buffer.from("Café\n", "utf8"));
    const decomposed = inspectNoteReviewText(Buffer.from("Cafe\u0301\n", "utf8"));
    expect(composed).toMatchObject({ kind: "text", text: "Café\n", summary: { bytes: 6 } });
    expect(decomposed).toMatchObject({
      kind: "text",
      text: "Cafe\u0301\n",
      summary: { bytes: 7, finalLineEnding: "lf" },
    });
  });

  it("distinguishes an empty note from text lacking a final line ending", () => {
    expect(inspectNoteReviewText(new Uint8Array())).toEqual({
      kind: "text",
      text: "",
      summary: {
        bytes: 0,
        hasBom: false,
        lineEndings: { crlf: 0, lf: 0, cr: 0 },
        finalLineEnding: "none",
        displayFlags: {
          mixedLineEndings: false,
          bidiControl: false,
          formatControl: false,
          otherControl: false,
        },
      },
    });
    expect(inspectNoteReviewText(Buffer.from("A"))).toMatchObject({
      kind: "text",
      summary: { bytes: 1, finalLineEnding: "none" },
    });
  });

  it("identifies Unicode display controls without changing the text", () => {
    const text = "English \u200E فارسی\r\n👩\u200D💻\n";
    expect(inspectNoteReviewText(Buffer.from(text))).toMatchObject({
      kind: "text",
      text,
      summary: {
        displayFlags: {
          mixedLineEndings: true,
          bidiControl: true,
          formatControl: true,
          otherControl: false,
        },
      },
    });
  });

  it("distinguishes ordinary whitespace from additional control characters", () => {
    expect(inspectNoteReviewText(Buffer.from("A\tB\n"))).toMatchObject({
      summary: { displayFlags: { otherControl: false, formatControl: false } },
    });
    expect(inspectNoteReviewText(Buffer.from("A\u000C B\u2028"))).toMatchObject({
      summary: { displayFlags: { otherControl: true } },
    });
  });

  it("refuses malformed UTF-8 without returning a partial text representation", () => {
    expect(inspectNoteReviewText(Uint8Array.of(0xc3, 0x28))).toEqual({
      kind: "unavailable",
      reason: "invalid_utf8",
    });
  });

  it("accepts the byte limit exactly and refuses larger input without truncation", () => {
    expect(MAX_REVIEW_TEXT_BYTES).toBe(32 * 1024);
    const bytes = Buffer.alloc(MAX_REVIEW_TEXT_BYTES, "a");
    expect(inspectNoteReviewText(bytes)).toMatchObject({
      kind: "text",
      text: "a".repeat(MAX_REVIEW_TEXT_BYTES),
      summary: { bytes: MAX_REVIEW_TEXT_BYTES },
    });
    expect(inspectNoteReviewText(Buffer.alloc(MAX_REVIEW_TEXT_BYTES + 1))).toEqual({
      kind: "unavailable",
      reason: "too_large",
    });
  });
});
