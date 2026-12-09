// The one-author-per-note guard (`provenance.stamp.oneAuthorPerNote`, off by default). A mutating
// call that names a note stamped for one verified principal is refused when the caller is a
// DIFFERENT verified principal. It runs where write provenance begins: for every mutating tool,
// before the confirmation gate and before the handler, so a refused call has written nothing and
// spent no confirmation.
//
// It compares only identities the server proved. The model a client claims is never consulted (a
// client can claim any model, and one agent's model string changes between versions). So these are
// never refused: a caller nobody verified (stdio, `auth.mode: none`), a note with no stamp, and a
// stamp for an unverified caller. Edits made outside the server are not seen at all.
//
// The stamp is a label in the note, not proof: a person who removes it releases the note. A caller
// can only ever be refused by a stamp, never granted anything by one.
import { err } from "@the-40-thieves/reliquary-tc-shared";
import type { CallerContext, ProvenanceSink, ToolDefinition } from "../mcp/registry/types";
import { enforcePathAcl } from "../vault/acl-path";
import { parseNoteLenient } from "../vault/frontmatter";
import { readNoteBounded } from "../vault/notes-io";
import { normalizeVaultPath, resolveVaultPath } from "../vault/paths";
import { isNotePath } from "../vault/write-gate";
import { authorIdentity, stampedAuthor } from "./attribution";
import { verifiedPrincipalOf } from "./recorder";
import type { StampConfig } from "./stamp";

/** Notes checked per call; a bulk call naming more is checked up to here. */
export const MAX_GUARDED_NOTES = 500;
/** A note larger than this is not read for its stamp; the guard refuses to change it. */
export const MAX_GUARDED_NOTE_BYTES = 64 * 1024 * 1024;
/** The stamp is looked for in this much of the start of a note, where frontmatter lives. */
export const STAMP_HEAD_CHARS = 1024 * 1024;

/** The note's author could not be established, so a verified caller may not change it. */
const UNVERIFIABLE = Symbol("unverifiable author");

/** The frontmatter's own value under `key` (never an inherited one). */
function stampValue(frontmatter: Record<string, unknown> | null | undefined, key: string): unknown {
  return Object.entries(frontmatter ?? {}).find(([name]) => name === key)?.[1];
}

/** The verified author stamped on the note at `rel`; undefined for no note, no stamp or an
 *  unreadable file; UNVERIFIABLE when the note is too large to read, or its frontmatter does not
 *  end within the part the stamp is looked for in. */
function authorOnDisk(
  root: string,
  rel: string,
  key: string,
): string | typeof UNVERIFIABLE | undefined {
  try {
    const { raw } = readNoteBounded(resolveVaultPath(root, rel), MAX_GUARDED_NOTE_BYTES);
    if (raw === null) return UNVERIFIABLE;
    const head = raw.slice(0, STAMP_HEAD_CHARS);
    const frontmatter = parseNoteLenient(head, rel).frontmatter;
    const cut = raw.length > head.length;
    if (cut && frontmatter === null && head.trimStart().startsWith("---")) return UNVERIFIABLE;
    return stampedAuthor(stampValue(frontmatter, key));
  } catch {
    return undefined;
  }
}

/** The notes `def` would change that `ctx` is allowed to change. A path the folder ACL denies is
 *  left out, so the ACL's own refusal is the only thing that caller learns about it. */
function changedNotes(
  def: ToolDefinition,
  input: unknown,
  ctx: CallerContext,
  root: string,
): string[] {
  const out = new Set<string>();
  let named: ReturnType<NonNullable<ToolDefinition["pathAcl"]>>;
  try {
    named = def.pathAcl?.(input, { root }) ?? [];
  } catch {
    return [];
  }
  for (const { op, path } of named) {
    if (op === "read" || out.size >= MAX_GUARDED_NOTES) continue;
    try {
      const rel = normalizeVaultPath(path);
      if (!isNotePath(rel)) continue;
      enforcePathAcl(ctx.acl, op, rel, root, ctx.grantedScopes);
      out.add(rel);
    } catch {
      // Not a usable path, or not this caller's to change: the handler's own checks answer it.
    }
  }
  return [...out];
}

/** Throws `author_collision` when the call names a note stamped for another verified principal. */
export function assertOneAuthor(
  def: ToolDefinition,
  input: unknown,
  ctx: CallerContext,
  root: string | undefined,
  frontmatterKey: string,
): void {
  const me = authorIdentity(verifiedPrincipalOf(ctx));
  if (me === undefined || root === undefined) return;
  for (const rel of changedNotes(def, input, ctx, root)) {
    const author = authorOnDisk(root, rel, frontmatterKey);
    if (author === UNVERIFIABLE)
      throw err.authorCollision(
        "this note is too large for its author stamp to be checked; nothing was written",
        { path: rel },
      );
    if (author !== undefined && author !== me)
      throw err.authorCollision(
        "this note is stamped as authored by a different verified principal; nothing was written",
        { path: rel },
      );
  }
}

/** The sink dispatch is given: `sink` itself unless the guard is on, in which case the guard runs
 *  first in `begin`. Everything else is the sink's own. */
export function provenanceSinkFor(
  sink: ProvenanceSink,
  stamp: Pick<StampConfig, "oneAuthorPerNote" | "frontmatterKey"> | undefined,
): ProvenanceSink {
  if (stamp?.oneAuthorPerNote !== true) return sink;
  const key = stamp.frontmatterKey;
  return {
    async begin(def, input, ctx, root) {
      assertOneAuthor(def, input, ctx, root, key);
      return sink.begin(def, input, ctx, root);
    },
    commit: (pending, outcome, result, written) => sink.commit(pending, outcome, result, written),
    ...(sink.recordPending
      ? { recordPending: (pending, after) => sink.recordPending?.(pending, after) }
      : {}),
  };
}
