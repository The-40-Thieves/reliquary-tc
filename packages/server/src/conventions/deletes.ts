// The archive-instead-of-delete rule of a conventions layer, judged from the path one call names.
//
//   deletes.archive_to: Archive   a note under this layer is moved to that folder, not deleted
//                                                                          delete_not_archived
//
// Like the read-before-edit rule it is about the call, not the note: a note at rest never breaks it,
// so lint_wiki has nothing to report. Nothing is read of the note, and whether it exists is not
// asked, so the verdict says nothing a caller could not read from the layer itself. A note already
// inside the archive folder is not judged: there is nowhere further to move it.
import { foldPath } from "../acl";
import { classificationFold } from "../vault/case-sensitivity";
import type { ConventionWarning, EffectiveConventions } from "./schema";

/** The tools whose call is a delete of the note they name. A move's source is not one. */
export const DELETE_TOOLS: ReadonlySet<string> = new Set(["delete_note", "delete_active_file"]);

/** True when the effective set carries the rule. */
export const hasDeleteRules = (eff: EffectiveConventions): boolean =>
  eff.deleteArchive !== undefined;

/** True when `path` is inside `folder`, folded the way the vault's filesystem folds names. */
function inside(eff: EffectiveConventions, path: string, folder: string): boolean {
  const ci = classificationFold(eff.caseInsensitive);
  return foldPath(path, ci).startsWith(`${foldPath(folder, ci)}/`);
}

/** The warning for a delete of `path`: none when the rule is off or the note is already archived. */
export function deleteWarnings(eff: EffectiveConventions, path: string): ConventionWarning[] {
  const rule = eff.deleteArchive;
  if (rule === undefined || inside(eff, path, rule.folder)) return [];
  const levels = new Map(Object.entries(eff.deleteSeverity ?? {}));
  const level = (levels.get("archive_to") ?? levels.get("*"))?.value ?? "warn";
  const to = `${rule.folder}/${path.slice(path.lastIndexOf("/") + 1)}`;
  return [
    {
      path,
      code: "delete_not_archived",
      property: "deletes",
      message: `Notes here are archived, not deleted: move this note to \`${to}\` with move_note instead of deleting it`,
      allowed: [rule.folder],
      source: rule.source,
      level,
    },
  ];
}
