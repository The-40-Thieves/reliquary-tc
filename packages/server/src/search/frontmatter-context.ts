import type { Frontmatter } from "../vault/frontmatter";

export function truncateWords(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit);
  if (/\s/.test(text[limit] ?? "")) return prefix.trimEnd();
  const boundary = prefix.lastIndexOf(" ");
  return boundary < 0 ? "" : prefix.slice(0, boundary).trimEnd();
}

function scalar(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
    return "";
  const text = String(value);
  const parts: string[] = [];
  let consumed = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("[[", cursor);
    if (start < 0) break;
    const end = text.indexOf("]", start + 2);
    if (end < 0) break;
    cursor = end + 1;
    if (end === start + 2 || text.charAt(end + 1) !== "]") continue;
    const target = text.slice(start + 2, end);
    const pipe = target.indexOf("|");
    const path = pipe < 0 ? target : target.slice(0, pipe);
    const alias = pipe < 0 ? "" : target.slice(pipe + 1);
    const label = alias || path.split(/[/\\]/).pop()?.replace(/\.md$/i, "") || "";
    parts.push(text.slice(consumed, start), label);
    consumed = end + 2;
    cursor = consumed;
  }
  parts.push(text.slice(consumed));
  return parts.join("").replace(/\s+/g, " ").trim();
}

export function frontmatterLines(fm: Frontmatter | null, fields: string[]): string[] {
  return fields.flatMap((field) => {
    const value = fm && Object.hasOwn(fm, field) ? fm[field] : undefined;
    const text = Array.isArray(value)
      ? value.map(scalar).filter(Boolean).join(", ")
      : scalar(value);
    const line = truncateWords(`${field}: ${text}`, 300);
    return text && line.length > field.length + 2 ? [line] : [];
  });
}
