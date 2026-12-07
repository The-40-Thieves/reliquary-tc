// The link rules of a conventions layer, judged from the links a note carries. vault/links.ts extracts
// the links (body and properties, code marked); nothing here parses Markdown.
//
//   links.style: wikilink   a Markdown link to a note is flagged          link_not_wikilink
//   links.dangling: false   a link that resolves to no note is flagged     link_dangling
//   links.parent            the note needs a link in a parent property,    link_parent_missing
//                           or a link to its folder's index note
//
// A link to a note is an internal link whose target has no file extension or ends in `.md`. An
// external URL, an anchor in the same note and a link inside code are never judged. A target with
// another extension is an attachment: no rule here judges it, so `![[diagram.png]]` and
// `[spec](spec.pdf)` pass every rule. That keeps the lookup to one listing of the vault's notes.
//
// Access: the lookup resolves over the notes the CALLER may read, as find_unresolved_links does. A
// link to a note the caller cannot read and a link to no note get the same warning, word for word,
// so neither a warning nor a refused write says whether a hidden note exists.
//
// Identity: `style` and `dangling` give one warning per distinct target, so the write gate can tell
// a bad link the note already had from one the write adds (blockingDelta keys on the target).
import {
  type ExtractedLink,
  normalizeLinkTarget,
  resolveTarget,
  type VaultIndex,
} from "../vault/links";
import type { ConventionWarning, EffectiveConventions, Severity } from "./schema";

/** The properties `links.parent: true` reads a parent link from. */
export const PARENT_PROPERTIES = ["up", "parent"];

/** The codes whose violations are told apart by link target. */
export const LINK_TARGET_CODES: ReadonlySet<string> = new Set([
  "link_not_wikilink",
  "link_dangling",
]);

/** The lookup of `links.dangling` and of the index-note half of `links.parent`: the note a link
 *  target resolves to among the notes of `index()`, which are the notes the caller may read. */
export const noteLookup =
  (index: () => VaultIndex) =>
  (target: string): string | undefined =>
    resolveTarget(index(), target).target_path;

/** A check made without one gives no verdict on the rules that resolve a target. */
export type LinkLookup = ReturnType<typeof noteLookup>;

/** What the link rules read of one note: its links, and the lookup that resolves a target. */
export interface NoteLinks {
  links: ExtractedLink[];
  resolve?: LinkLookup | undefined;
}

/** True when the effective set carries a rule this module judges. */
export const hasLinkRules = (eff: EffectiveConventions): boolean =>
  eff.linkStyle !== undefined || eff.linkDangling !== undefined || eff.linkParent !== undefined;

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const EXTENSION = /\.([a-z0-9]{1,8})$/i;
const INDEX_NAMES = new Set(["index", "readme"]);

interface NoteTarget {
  link: ExtractedLink;
  /** The target as a vault path or note name: no fragment, no query, percent-decoded. */
  target: string;
  /** False when the target has a file extension other than `.md`: an attachment, never judged. */
  note: boolean;
}

const isWikiSyntax = (l: ExtractedLink): boolean =>
  l.raw.startsWith("[[") || l.raw.startsWith("![[");

/** The internal target of a link outside code; undefined for a URL, an anchor or a link in code. */
function targetOf(link: ExtractedLink): NoteTarget | undefined {
  if (link.inCodeblock) return undefined;
  let target = link.target.trim();
  if (SCHEME.test(target)) return undefined;
  if (!isWikiSyntax(link)) {
    const cut = target.search(/[#?]/);
    if (cut >= 0) target = target.slice(0, cut);
    try {
      target = decodeURIComponent(target);
    } catch {
      // not percent-encoded: judged as written
    }
  }
  if (target === "") return undefined;
  const extension = EXTENSION.exec(target)?.at(1)?.toLowerCase();
  return { link, target, note: extension === undefined || extension === "md" };
}

/** The first of each distinct target, case-folded, in the order written. */
function distinct(targets: NoteTarget[]): NoteTarget[] {
  const seen = new Set<string>();
  return targets.filter((t) => {
    const key = t.target.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const sansMd = (p: string): string => normalizeLinkTarget(p).replace(/\.md$/i, "").toLowerCase();

const folderOf = (p: string): string => p.slice(0, p.lastIndexOf("/") + 1).toLowerCase();

/** True when `target` names the note at `path`, by its vault path or by its name alone. */
function namesItself(path: string, target: string): boolean {
  const own = sansMd(path);
  const named = sansMd(target);
  return named === own || named === own.slice(own.lastIndexOf("/") + 1);
}

/** A folder's index note: named like its folder, or `index.md` or `README.md`, in any case. */
function isIndexNote(path: string): boolean {
  const parts = sansMd(path).split("/");
  const name = parts.pop() ?? "";
  return INDEX_NAMES.has(name) || name === parts.pop();
}

/** True when `links.parent` is set and the note has neither a link in a parent property nor a link
 *  to its folder's index note. An index note needs none; without a lookup there is no verdict. */
function parentMissing(
  eff: EffectiveConventions,
  path: string,
  note: NoteLinks,
  targets: NoteTarget[],
): boolean {
  const rule = eff.linkParent;
  const { resolve } = note;
  if (!rule || isIndexNote(path)) return false;
  const inProperty = targets.some(
    (t) => t.link.property !== undefined && rule.values.includes(t.link.property),
  );
  if (inProperty || !resolve) return false;
  const here = folderOf(path);
  return !targets.some((t) => {
    const hit = resolve(t.target);
    return hit !== undefined && isIndexNote(hit) && folderOf(hit) === here;
  });
}

/** The warnings of the link rules for one note. Without `note` the rules give no verdict. */
export function linkWarnings(
  eff: EffectiveConventions,
  path: string,
  note: NoteLinks | undefined,
): ConventionWarning[] {
  if (note === undefined || !hasLinkRules(eff)) return [];
  const levels = new Map(Object.entries(eff.linkSeverity ?? {}));
  const level = (rule: string): Severity => (levels.get(rule) ?? levels.get("*"))?.value ?? "warn";
  const base = { path, property: "links" };
  const targets = note.links.flatMap((l) => targetOf(l) ?? []);
  const toNotes = targets.filter((t) => t.note);
  const out: ConventionWarning[] = [];
  if (eff.linkStyle)
    // By syntax, not kind: a Markdown embed of a note (`![a](note.md)`) has kind "embed".
    for (const t of distinct(toNotes.filter((x) => !isWikiSyntax(x.link))))
      out.push({
        ...base,
        code: "link_not_wikilink",
        message: `The link to "${t.target}" must be a wikilink ([[...]]), not a Markdown link`,
        values: [t.target],
        source: eff.linkStyle.source,
        level: level("style"),
      });
  const { resolve } = note;
  if (eff.linkDangling && resolve)
    for (const t of distinct(toNotes))
      if (!namesItself(path, t.target) && resolve(t.target) === undefined)
        out.push({
          ...base,
          code: "link_dangling",
          message: `The link target "${t.target}" does not resolve to a note`,
          values: [t.target],
          source: eff.linkDangling.source,
          level: level("dangling"),
        });
  // Only a link to a note can be a parent: an attachment in a parent property is none.
  if (eff.linkParent && parentMissing(eff, path, note, toNotes))
    out.push({
      ...base,
      code: "link_parent_missing",
      message: `The note needs a parent link: a link to its folder's index note (named like the folder, index.md or README.md), or a link in one of these properties: ${eff.linkParent.values.join(", ")}`,
      source: eff.linkParent.source,
      level: level("parent"),
    });
  return out;
}
