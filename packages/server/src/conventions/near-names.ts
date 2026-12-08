// The near-duplicate-name rule of a conventions layer, judged for a note one call creates.
//
//   filenames.near_duplicate: true   a note created here whose name closely matches the name of a
//                                    note the caller may read is reported   filename_near_duplicate
//
// Two names closely match when they are equal after exactly this: the `.md` extension is dropped,
// the name is NFC-normalised and lower-cased, and every whitespace, separator and punctuation
// character is removed (Unicode White_Space, Z* and P*: spaces, hyphens, underscores, dots, brackets,
// quotes). Letters, digits, marks and symbols are compared as written. There is no score and no edit
// distance: `Project Plan`, `project-plan` and `ProjectPlan` match, `Project Plans` does not.
//
// A name equal as written is not reported: that is `filenames.unique`. Where that rule is set, a
// name that differs by case alone is its to report too (it compares names without case), so one
// pair of notes never gets both warnings. The rule only warns and takes no level: the match is a
// heuristic. It is about the call, like the read-before-edit rule: an edit or an overwrite of a note
// that was already there is not judged, and lint_wiki has nothing to report.
import { MAX_SCAN_WARNINGS } from "../util/scan-caps";
import type { ConventionWarning, EffectiveConventions } from "./schema";

/** A note's name as written: the file name without `.md`, NFC. */
export const noteStem = (path: string): string =>
  path
    .slice(path.lastIndexOf("/") + 1)
    .normalize("NFC")
    .replace(/\.md$/i, "");

/** The key closely matching names share. Empty for a name made of nothing but what is removed. */
export const looseNameKey = (path: string): string =>
  noteStem(path)
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]/gu, "");

/** The readable notes named closely like a path and not exactly like it, in path order. */
export type NearLookup = (path: string) => string[];

/** True when the effective set carries the rule. */
export const hasNearNameRule = (eff: EffectiveConventions): boolean =>
  eff.filenameNearDuplicate !== undefined;

/** The warning for a note created at `path`: none when the rule is off or no readable note matches. */
export function nearNameWarnings(
  eff: EffectiveConventions,
  path: string,
  near: NearLookup,
): ConventionWarning[] {
  const rule = eff.filenameNearDuplicate;
  if (rule === undefined) return [];
  const folded = noteStem(path).toLowerCase();
  const others = near(path).filter(
    (other) => !eff.filenameUnique || noteStem(other).toLowerCase() !== folded,
  );
  const first = others.at(0);
  if (first === undefined) return [];
  const more = others.length > 1 ? ` (and ${others.length - 1} more)` : "";
  return [
    {
      path,
      code: "filename_near_duplicate",
      property: "filename",
      message: `A note with a closely matching name already exists: ${first}${more}. If they cover the same subject, extend that note instead of keeping both`,
      values: others.slice(0, MAX_SCAN_WARNINGS),
      source: rule.source,
      level: "warn",
    },
  ];
}
