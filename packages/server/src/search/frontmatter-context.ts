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
  return String(value)
    .replace(/\[\[([^\]]+)\]\]/g, (_, target: string) => {
      const [path, alias] = target.split("|");
      return alias ?? (path ?? "").split(/[/\\]/).pop()?.replace(/\.md$/i, "") ?? "";
    })
    .replace(/\s+/g, " ")
    .trim();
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
