// lint_wiki's orphan fix: the folder's hand-written index note, and a patch_note call that links
// the orphan from it. An index note is a note named like its folder, `index.md` or `README.md`
// (any case), in the orphan's folder or the nearest ancestor folder that has one; the vault root
// is not a folder's index. The generated wiki index is never a target: the server rewrites it.
// Read-only: this module only builds the proposal.
import type { globPredicate } from "../../../acl";
import { parseNoteLenient } from "../../../vault/frontmatter";
import { resolveSection } from "../../m1/notes/anchors";
import { matchHeadingBoundary } from "../../m1/notes/heading-syntax";
import type { ReadRefusals } from "../../read-refusals";
import { isGeneratedPage } from "./wiki-generated-seal";

type Anchor = { type: "frontmatter" } | { type: "heading"; heading: string; occurrence?: number };

export interface IndexTarget {
  path: string;
  anchor: Anchor;
}

export interface IndexFinderOptions {
  /** Every note the caller may read. An index note outside it does not exist for this caller. */
  notes: readonly string[];
  /** False for a path that must not be patched (generated wiki pages, raw sources) or whose
   *  links the orphan scan ignores, where a new link would rescue nothing. */
  patchable: ReturnType<typeof globPredicate>;
  /** Reads a note under `root`; a refused read counts there and is no index note here. */
  root: string;
  refusals: Pick<ReadRefusals, "read">;
}

/** Where an appended line lands: under the note's first heading (to the end of what it spans),
 *  or in the body above the first heading when there is none to name. */
function anchorFor(raw: string, path: string): Anchor {
  const { body } = parseNoteLenient(raw, path);
  const preamble = resolveSection(body, { type: "frontmatter" });
  const line = preamble.found ? body.split(/\r?\n/)[preamble.endIndex] : undefined;
  const title = line === undefined ? "" : (matchHeadingBoundary(line)?.title ?? "");
  if (title === "") return { type: "frontmatter" };
  const heading = { type: "heading" as const, heading: title };
  const section = resolveSection(body, heading);
  if (section.found) return heading;
  return section.reason === "ambiguous" ? { ...heading, occurrence: 1 } : { type: "frontmatter" };
}

const INDEX_NAMES = ["index.md", "readme.md"];

/** A lookup from an orphan to its folder's index note. Each candidate index is read once. */
export function indexNoteFinder(opts: IndexFinderOptions) {
  const byLower = new Map<string, string>();
  for (const p of opts.notes) if (!byLower.has(p.toLowerCase())) byLower.set(p.toLowerCase(), p);
  const targets = new Map<string, IndexTarget | null>();
  const targetAt = (path: string): IndexTarget | null => {
    const known = targets.get(path);
    if (known !== undefined) return known;
    const raw = opts.patchable(path) ? opts.refusals.read(opts.root, path) : null;
    const target =
      raw === null || isGeneratedPage(raw) ? null : { path, anchor: anchorFor(raw, path) };
    targets.set(path, target);
    return target;
  };
  return (orphan: string): IndexTarget | undefined => {
    for (let dir = parentOf(orphan); dir !== ""; dir = parentOf(dir)) {
      const folder = dir.toLowerCase();
      const name = folder.slice(folder.lastIndexOf("/") + 1);
      for (const file of [`${name}.md`, ...INDEX_NAMES]) {
        const path = byLower.get(`${folder}/${file}`);
        if (path === undefined || path === orphan) continue;
        const target = targetAt(path);
        if (target) return target;
      }
    }
    return undefined;
  };
}

const parentOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));

/** Characters a wikilink target cannot carry as plain text. */
const UNLINKABLE = /[[\]|#^]/;

/** The patch_note arguments that append a link to `orphan` in `index`, or undefined when the
 *  orphan's path cannot be written as a wikilink. */
export function linkFromIndexArgs(
  vaultId: string,
  orphan: string,
  index: IndexTarget,
): Record<string, unknown> | undefined {
  const target = orphan.replace(/\.md$/i, "");
  if (UNLINKABLE.test(target)) return undefined;
  return {
    vault: vaultId,
    path: index.path,
    operation: "append",
    anchor: index.anchor,
    content: `- [[${target}]]`,
  };
}
