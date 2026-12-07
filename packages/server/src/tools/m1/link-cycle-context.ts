// find_link_cycles `include_context` (Refs #1332): the line each link of a returned loop is written
// on. The server does not judge the wording; a caller reads the lines to tell a loop of pointers
// ("see X") from one whose notes hold the fact. Only the notes of the returned page are read again,
// each once, through the same refusal-counting read the graph pass used.
import { z } from "zod";
import type { ScanSteps } from "../../util/scan-steps";
import { splitFrontmatterBody } from "../../vault/frontmatter";
import {
  buildVaultIndex,
  type ExtractedLink,
  resolveTarget,
  type VaultIndex,
} from "../../vault/links";
import { propertyKey } from "../link-graph";
import type { ReadRefusals } from "../read-refusals";
import { ScanWarnings } from "../scan-warnings";
import { isExternal, readLinks } from "../wiki-scan";

/** Longest `text` of one link, in code points. A longer line is cut and flagged `truncated`. */
export const LINK_CONTEXT_TEXT_CAP = 300;
/** UTF-8 bytes of `text` one response may carry over all its links. */
export const LINK_CONTEXT_BYTE_BUDGET = 64 * 1024;

const CycleLinkContext = z.object({
  from: z.string(),
  to: z.string(),
  /** 1-based line of the note file holding the first link from `from` to `to` outside code. */
  line: z.number().int().optional(),
  /** That line, trimmed and capped at LINK_CONTEXT_TEXT_CAP code points. */
  text: z.string().optional(),
  /** True when `text` was cut at the cap. */
  truncated: z.boolean().optional(),
  /** The frontmatter property the link is written in; absent for a body link. */
  property: z.string().optional(),
  /** Further links from `from` to `to` after the reported one. */
  more: z.number().int().optional(),
  /** True when the note no longer holds the link (it changed or went away during the call). */
  missing: z.boolean().optional(),
});

type CycleLink = z.infer<typeof CycleLinkContext>;
type Written = Omit<CycleLink, "from" | "to" | "missing"> & { text: string };

/** Spread into find_link_cycles' output schema. Both keys are absent without `include_context`. */
export const linkContextShape = {
  /** One entry per returned cycle, in the same order: its links, the closing one included. */
  link_context: z.array(z.array(CycleLinkContext)).optional(),
  /** True when LINK_CONTEXT_BYTE_BUDGET ran out: the links after that point carry no line or text. */
  context_truncated: z.boolean().optional(),
};

export interface LinkContextScope {
  root: string;
  /** The notes the graph was built from, so a link resolves the way its edge did. */
  notes: string[];
  /** The graph pass's counter: a read refused here is counted with the others, never named. */
  refusals: ReadRefusals;
  /** find_link_cycles' `property`: only links written in it are context. */
  property?: string | undefined;
}

interface ContextState {
  scope: LinkContextScope;
  index: VaultIndex;
  key: string | undefined;
  /** Per note: its links by target, or null when the read was refused. */
  notes: Map<string, Map<string, Written> | null>;
  bytesLeft: number;
  cut: boolean;
}

function capText(line: string): Pick<Written, "text" | "truncated"> {
  const text = line.trim();
  if (text.length <= LINK_CONTEXT_TEXT_CAP) return { text };
  let kept = "";
  let points = 0;
  for (const point of text) {
    if (points++ === LINK_CONTEXT_TEXT_CAP) return { text: kept, truncated: true };
    kept += point;
  }
  return { text };
}

const propertyOf = (l: ExtractedLink): string | undefined =>
  l.source === "property" ? l.property : undefined;

/** The note `l` resolves to when the graph pass made an edge of it, under the same rules. */
function edgeTarget(l: ExtractedLink, rel: string, state: ContextState): string | undefined {
  if (l.inCodeblock || isExternal(l.kind, l.target)) return undefined;
  if (l.target === "" || l.target.startsWith("#")) return undefined;
  const property = propertyOf(l);
  if (state.key !== undefined && (property === undefined || propertyKey(property) !== state.key))
    return undefined;
  const r = resolveTarget(state.index, l.target);
  return r.resolved && r.target_path && r.target_path !== rel ? r.target_path : undefined;
}

const isGone = (e: unknown): boolean =>
  e instanceof Error && ["ENOENT", "note_not_found"].includes(String(Reflect.get(e, "code")));

/** A note's links by target: the first occurrence of each, with the count of the rest. Null when
 *  the read was refused; empty when the note went away after the graph pass. */
function writtenLinks(rel: string, state: ContextState): Map<string, Written> | null {
  const written = new Map<string, Written>();
  let note: ReturnType<typeof readLinks>;
  try {
    // A throwaway warning list: the graph pass already reported this note's frontmatter.
    note = readLinks(state.scope.root, rel, new ScanWarnings(state.scope.refusals));
  } catch (e) {
    if (isGone(e)) return written;
    throw e;
  }
  if (note === null) return null;
  const lines = note.raw.split(/\r?\n/);
  // A body link counts lines from the body's first line, a property link from the file's.
  const head = note.raw.slice(0, note.raw.length - splitFrontmatterBody(note.raw).length);
  const bodyOffset = head.split("\n").length - 1;
  for (const l of note.links) {
    const to = edgeTarget(l, rel, state);
    if (to === undefined) continue;
    const first = written.get(to);
    if (first) {
      first.more = (first.more ?? 0) + 1;
      continue;
    }
    const property = propertyOf(l);
    const line = property === undefined ? bodyOffset + l.line : l.line;
    written.set(to, {
      line,
      ...capText(lines.at(line - 1) ?? ""),
      ...(property === undefined ? {} : { property }),
    });
  }
  return written;
}

function contextFor(from: string, to: string, state: ContextState): CycleLink {
  if (state.cut) return { from, to };
  let written = state.notes.get(from);
  if (written === undefined) {
    written = writtenLinks(from, state);
    state.notes.set(from, written);
  }
  if (written === null) return { from, to };
  const link = written.get(to);
  if (!link) return { from, to, missing: true };
  const bytes = Buffer.byteLength(link.text);
  if (bytes > state.bytesLeft) {
    state.cut = true;
    return { from, to };
  }
  state.bytesLeft -= bytes;
  return { from, to, ...link };
}

/** The written form of every link of `cycles` (each a path whose last node repeats the first).
 *  One step per link, so a handler drains it with `drainYielding`. */
export function* cycleLinkContextSteps(
  scope: LinkContextScope,
  cycles: string[][],
): ScanSteps<{ link_context: CycleLink[][]; context_truncated?: true }> {
  const state: ContextState = {
    scope,
    index: buildVaultIndex(scope.notes),
    key: scope.property === undefined ? undefined : propertyKey(scope.property),
    notes: new Map(),
    bytesLeft: LINK_CONTEXT_BYTE_BUDGET,
    cut: false,
  };
  const link_context: CycleLink[][] = [];
  for (const cycle of cycles) {
    const links: CycleLink[] = [];
    let from: string | undefined;
    for (const to of cycle) {
      if (from !== undefined) links.push(contextFor(from, to, state));
      from = to;
      yield;
    }
    link_context.push(links);
  }
  return { link_context, ...(state.cut ? { context_truncated: true as const } : {}) };
}
