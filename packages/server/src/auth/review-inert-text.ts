import { escapeHtml } from "./as-pages";

/** Note text as inert HTML text, with backslashes and invisible characters shown as escapes. */
export function visibleText(text: string): string {
  const visible = text.replace(/\\|\r\n|[\r\n\t]|\p{Cf}|\p{Cc}|\p{Zl}|\p{Zp}/gu, (char) => {
    switch (char) {
      case "\\":
        return "\\\\";
      case "\r\n":
        return "\\r\\n\n";
      case "\r":
        return "\\r\n";
      case "\n":
        return "\\n\n";
      case "\t":
        return "\\t";
      default:
        return `\\u{${char.codePointAt(0)?.toString(16).toUpperCase()}}`;
    }
  });
  return escapeHtml(visible);
}
