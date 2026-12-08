// Structural accessibility checks on server-rendered review markup. No DOM library:
// the pages escape every "<" in content, so each "<" left in the output opens a real tag.

interface Tag {
  name: string;
  close: boolean;
  attrs: Map<string, string>;
  start: number;
  end: number;
}

const TAG = /<(\/?)([a-z][a-z0-9]*)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*>/g;
const ATTR = /([a-z-]+)(?:="([^"]*)")?/g;

export function tagsOf(html: string): Tag[] {
  return [...html.matchAll(TAG)].map((match) => ({
    name: match[2] ?? "",
    close: match[1] === "/",
    attrs: new Map([...(match[3] ?? "").matchAll(ATTR)].map((a) => [a[1] ?? "", a[2] ?? ""])),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

const opening = (html: string, name: string) =>
  tagsOf(html).filter((tag) => !tag.close && tag.name === name);

/** Text inside an element, with nested tags removed. */
export function textOf(html: string, tag: Tag): string {
  const close = html.indexOf(`</${tag.name}>`, tag.end);
  return html
    .slice(tag.end, close < 0 ? tag.end : close)
    .split(/<[^>]*>/)
    .join("")
    .trim();
}

function documentProblems(html: string): string[] {
  const problems: string[] = [];
  const tags = tagsOf(html);
  if (!html.startsWith("<!doctype html>")) problems.push("no doctype");
  if (html.split("<").length - 2 !== tags.length) problems.push("a '<' that is not a known tag");
  if (!opening(html, "html")[0]?.attrs.get("lang")) problems.push("html has no lang");
  const title = opening(html, "title")[0];
  if (!title || !textOf(html, title)) problems.push("no title text");
  if (opening(html, "main").length !== 1) problems.push("not exactly one main landmark");
  for (const nav of opening(html, "nav"))
    if (!nav.attrs.get("aria-label")) problems.push("nav landmark has no label");
  if (opening(html, "img").length) problems.push("unexpected image");
  return problems;
}

function headingProblems(html: string): string[] {
  const problems: string[] = [];
  const levels = tagsOf(html)
    .filter((tag) => !tag.close && /^h[1-6]$/.test(tag.name))
    .map((tag) => ({ level: Number(tag.name[1]), text: textOf(html, tag) }));
  if (levels.filter((h) => h.level === 1).length !== 1) problems.push("not exactly one h1");
  if (levels[0]?.level !== 1) problems.push("first heading is not the h1");
  levels.forEach((heading, i) => {
    if (!heading.text) problems.push(`empty h${heading.level}`);
    const previous = levels[i - 1]?.level ?? 1;
    if (heading.level > previous + 1)
      problems.push(`h${previous} is followed by h${heading.level}`);
  });
  return problems;
}

function controlProblems(html: string): string[] {
  const problems: string[] = [];
  const tags = tagsOf(html);
  const labelled = new Set(opening(html, "label").map((label) => label.attrs.get("for")));
  for (const tag of tags.filter((t) => !t.close)) {
    const tabindex = tag.attrs.get("tabindex");
    if (tabindex !== undefined && tabindex !== "0" && tabindex !== "-1")
      problems.push(`tabindex ${tabindex} on ${tag.name}`);
    if (tag.attrs.has("style")) problems.push(`inline style on ${tag.name}`);
    if (tag.attrs.has("onclick") || tag.attrs.get("role") === "button")
      problems.push(`${tag.name} imitates a button`);
    if (tag.name === "button") {
      if (!textOf(html, tag)) problems.push("button without text");
      if (!tag.attrs.get("type")) problems.push("button without a type");
    }
    const field = ["select", "textarea"].includes(tag.name) || tag.name === "input";
    if (!field || tag.attrs.get("type") === "hidden") continue;
    if (!tag.attrs.get("aria-label") && !labelled.has(tag.attrs.get("id")))
      problems.push(`${tag.name} has no accessible name`);
  }
  return problems;
}

function linkProblems(html: string): string[] {
  const problems: string[] = [];
  const ids = tagsOf(html).flatMap((tag) => (tag.attrs.has("id") ? [tag.attrs.get("id")] : []));
  if (new Set(ids).size !== ids.length) problems.push("duplicate id");
  for (const link of opening(html, "a")) {
    const href = link.attrs.get("href") ?? "";
    if (!textOf(html, link)) problems.push(`link ${href} has no text`);
    if (href.startsWith("#") && !ids.includes(href.slice(1)))
      problems.push(`link target ${href} does not exist`);
  }
  for (const tag of tagsOf(html)) {
    const names = tag.attrs.get("aria-labelledby");
    if (names && !ids.includes(names)) problems.push(`aria-labelledby ${names} does not exist`);
  }
  return problems;
}

/** Every structural problem found in one rendered page; empty when the page passes. */
export function auditReviewHtml(html: string): string[] {
  return [
    ...documentProblems(html),
    ...headingProblems(html),
    ...controlProblems(html),
    ...linkProblems(html),
  ];
}

/** Focusable elements in document order, which is the tab order when no tabindex is positive. */
export function tabOrder(html: string): string[] {
  return tagsOf(html)
    .filter((tag) => !tag.close && (tag.name === "button" || tag.attrs.has("href")))
    .filter((tag) => tag.name !== "link")
    .map((tag) => tag.attrs.get("id") ?? tag.attrs.get("href") ?? textOf(html, tag));
}
