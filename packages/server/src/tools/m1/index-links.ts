// Structural links for find_link_cycles (Refs #1332): a folder's index note links down to the
// notes in that folder and they link back up, which is navigation and not a loop worth fixing.
import { globPredicate } from "../../acl";
import type { ScanSteps } from "../../util/scan-steps";

export const INDEX_NAMES_MAX = 32;
/** Stands for the name of the folder a note sits in (a "folder note", `area/area.md`). */
export const FOLDER_NAME_TOKEN = "{folder}";

const fold = (s: string): string => s.normalize("NFC").toLowerCase();

/** Whether a note `name` (in `folder`) is one of the caller's index notes. */
function nameMatcher(entry: string) {
  const wanted = entry.replace(/\.md$/i, "");
  const match = wanted === FOLDER_NAME_TOKEN ? undefined : globPredicate(wanted, true);
  return (name: string, folder: string): boolean =>
    match ? match(name) : folder !== "" && fold(name) === fold(folder);
}

type NameMatch = ReturnType<typeof nameMatcher>;

/** The folder prefix an index note covers ("" at the vault root), or undefined for other notes. */
function indexPrefix(path: string, matchers: NameMatch[]): string | undefined {
  const slash = path.lastIndexOf("/");
  const dir = slash < 0 ? "" : path.slice(0, slash);
  const name = path.slice(slash + 1).replace(/\.md$/i, "");
  const folder = dir.slice(dir.lastIndexOf("/") + 1);
  if (!matchers.some((m) => m(name, folder))) return undefined;
  return dir === "" ? "" : `${dir}/`;
}

/** `out` without the links between an index note and the notes in its folder or below, in either
 *  direction. `names` are note names or globs, matched without case against the file name less
 *  `.md`. One step per note. */
export function* withoutIndexLinksSteps(
  out: Map<string, Set<string>>,
  names: string[],
): ScanSteps<{ out: Map<string, Set<string>>; ignored: number }> {
  const matchers = names.map(nameMatcher);
  const prefixes = new Map<string, string>();
  for (const path of out.keys()) {
    const prefix = indexPrefix(path, matchers);
    if (prefix !== undefined) prefixes.set(path, prefix);
    yield;
  }
  const covers = (index: string, other: string): boolean => {
    const prefix = prefixes.get(index);
    return prefix !== undefined && other.startsWith(prefix);
  };
  const kept = new Map<string, Set<string>>();
  let ignored = 0;
  for (const [path, targets] of out) {
    const keep = new Set<string>();
    for (const target of targets) {
      if (covers(path, target) || covers(target, path)) ignored++;
      else keep.add(target);
    }
    kept.set(path, keep);
    yield;
  }
  return { out: kept, ignored };
}
