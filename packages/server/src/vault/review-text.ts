/** Provisional review content limit, not a note write or read limit. */
export const MAX_REVIEW_TEXT_BYTES = 32 * 1024;

type ReviewLineEnding = "crlf" | "lf" | "cr" | "none";

interface ReviewTextSummary {
  bytes: number;
  hasBom: boolean;
  lineEndings: { crlf: number; lf: number; cr: number };
  finalLineEnding: ReviewLineEnding;
  displayFlags: {
    mixedLineEndings: boolean;
    bidiControl: boolean;
    formatControl: boolean;
    otherControl: boolean;
  };
}

type NoteReviewText =
  | { kind: "text"; text: string; summary: ReviewTextSummary }
  | { kind: "unavailable"; reason: "too_large" | "invalid_utf8" };

/**
 * Describe already-supplied bytes without truncation or normalization.
 * This does not fetch a note, establish review eligibility or confer authority.
 * Callers must independently authorize access and render the text as inert data.
 */
export function inspectNoteReviewText(bytes: Uint8Array): NoteReviewText {
  if (bytes.byteLength > MAX_REVIEW_TEXT_BYTES) {
    return { kind: "unavailable", reason: "too_large" };
  }
  let text: string;
  try {
    // ignoreBOM retains U+FEFF rather than silently dropping the original bytes.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { kind: "unavailable", reason: "invalid_utf8" };
  }
  const lineEndings = { crlf: 0, lf: 0, cr: 0 };
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    if (match[0] === "\r\n") lineEndings.crlf++;
    else if (match[0] === "\n") lineEndings.lf++;
    else lineEndings.cr++;
  }
  const finalLineEnding = text.endsWith("\r\n")
    ? "crlf"
    : text.endsWith("\n")
      ? "lf"
      : text.endsWith("\r")
        ? "cr"
        : "none";
  const hasBom = text.startsWith("\uFEFF");
  return {
    kind: "text",
    text,
    summary: {
      bytes: bytes.byteLength,
      hasBom,
      lineEndings,
      finalLineEnding,
      displayFlags: {
        mixedLineEndings:
          Number(lineEndings.crlf > 0) + Number(lineEndings.lf > 0) + Number(lineEndings.cr > 0) >
          1,
        bidiControl: /\p{Bidi_Control}/u.test(text),
        formatControl: /\p{Cf}/u.test(hasBom ? text.slice(1) : text),
        otherControl: /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text.replace(/[\r\n\t]/g, "")),
      },
    },
  };
}
