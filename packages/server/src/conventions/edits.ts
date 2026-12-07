// The read-before-edit rule of a conventions layer, judged from facts about one call.
//
//   edits.require_prev_hash: true   an edit of a note that already exists must carry the note's
//                                   hash as prev_hash                       edit_without_prev_hash
//
// The rule is about the call, not the note: a note at rest never breaks it, so lint_wiki has nothing
// to report, and the write gate counts the violation as one the write adds whenever the call makes it.
// A hash that is supplied and wrong is the CAS conflict the tools already raise; only a missing one
// is judged here. Nothing is read of the note: the verdict rests on whether it existed and whether the
// call proved a read. The gate exempts a caller who may not read the note: they cannot hold its hash.
import type { ConventionWarning, EffectiveConventions } from "./schema";

/** The general-purpose edit tools that take `prev_hash`, offered to a caller whose tool cannot carry
 *  one. Not every hash-taking tool: the table tools are no substitute for a task or property edit. */
export const PREV_HASH_TOOLS = [
  "write_note",
  "append_note",
  "patch_note",
  "update_frontmatter",
  "add_tag",
  "remove_tag",
];

/** What the rule reads of one write. */
export interface EditCall {
  /** The note was there before this call first wrote it. */
  existed: boolean;
  /** The call supplied a prev_hash for the note and it matched. */
  proved: boolean;
  tool: string;
  /** The tool's input has a `prev_hash` field. */
  takesHash: boolean;
}

/** True when the effective set carries the rule. */
export const hasEditRules = (eff: EffectiveConventions): boolean => eff.editPrevHash !== undefined;

const NEEDS_PROOF = "Editing an existing note here needs proof that you read it";

const messageFor = (call: EditCall): string =>
  call.takesHash
    ? `${NEEDS_PROOF}: read the note and pass its content_hash as prev_hash`
    : `${NEEDS_PROOF}, and ${call.tool} takes no prev_hash: read the note, then edit it with a tool that takes one (${PREV_HASH_TOOLS.join(", ")})`;

/** The warning for one write: none when the rule is off, the note is new, or the read was proved. */
export function editWarnings(
  eff: EffectiveConventions,
  path: string,
  call: EditCall,
): ConventionWarning[] {
  const rule = eff.editPrevHash;
  if (rule === undefined || !call.existed || call.proved) return [];
  const levels = new Map(Object.entries(eff.editSeverity ?? {}));
  const level = (levels.get("require_prev_hash") ?? levels.get("*"))?.value ?? "warn";
  return [
    {
      path,
      code: "edit_without_prev_hash",
      property: "edits",
      message: messageFor(call),
      ...(call.takesHash ? {} : { allowed: PREV_HASH_TOOLS }),
      source: rule.source,
      level,
    },
  ];
}
