import { hasManagedReviewOwnership } from "./managed-write-ownership";
import { readNoteReviewText } from "./notes-io";
import { normalizeVaultPath, resolveVaultPath } from "./paths";
import type { ExactNoteReplacement } from "./persist-note";

/** Check only the retained before text, after current read eligibility.
 * Does not reprocess the proposal or grant operation authority. */
export function managedReviewBaselineMatches(expected: ExactNoteReplacement): boolean {
  try {
    if (
      !hasManagedReviewOwnership(expected.root) ||
      !/\.md$/i.test(expected.rel) ||
      normalizeVaultPath(expected.rel) !== expected.rel
    )
      return false;
    const current = readNoteReviewText(resolveVaultPath(expected.root, expected.rel));
    return current.kind === "text" && current.text === expected.before;
  } catch {
    return false;
  }
}
