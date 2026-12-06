// The rules a note's path is judged by, whatever its frontmatter: the file-name pattern, the unique
// name, and what the folder may hold (note types, file extensions). Pure but for the name lookup the
// caller passes in; NoteNames is that lookup, built from the notes one caller may read.
import type { FolderAcl } from "../acl";
import { MAX_SCAN_WARNINGS } from "../util/scan-caps";
import { drainSteps } from "../util/scan-steps";
import { memoizedReadableResolved } from "../vault/acl-read-filter";
import { walkVaultSteps } from "../vault/paths";
import { compileFilenamePattern, matchesFilename } from "./filename-pattern";
import type { ConventionWarning, EffectiveConventions, Severity } from "./schema";

/** True when the effective set carries a rule this module judges. */
export const hasNamingRules = (eff: EffectiveConventions): boolean =>
  eff.filenamePatterns !== undefined ||
  eff.filenameUnique !== undefined ||
  eff.allowedTypes !== undefined ||
  eff.fileTypes !== undefined;

const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1).normalize("NFC");

/** The name notes are told apart by: the file name without `.md`, NFC, case-folded (as links resolve). */
const nameKey = (path: string): string => fileName(path).replace(/\.md$/i, "").toLowerCase();

function matchesAny(patterns: string[], name: string): boolean {
  return patterns.some((source) => {
    const compiled = compileFilenamePattern(source);
    // A pattern the parser refused never reaches a layer; one that did is not held against the note.
    return "error" in compiled || matchesFilename(compiled, name);
  });
}

const cap = (values: string[]): string[] => values.slice(0, MAX_SCAN_WARNINGS);

/** `filenames.pattern` and `filenames.unique` for one note. */
function nameWarnings(
  eff: EffectiveConventions,
  path: string,
  names: NameLookup | undefined,
): ConventionWarning[] {
  const out: ConventionWarning[] = [];
  const name = fileName(path);
  const levels = new Map(Object.entries(eff.filenameSeverity ?? {}));
  const level = (rule: string): Severity => (levels.get(rule) ?? levels.get("*"))?.value ?? "warn";
  const patterns = eff.filenamePatterns;
  if (patterns && !matchesAny(patterns.values, name))
    out.push({
      path,
      code: "filename_pattern",
      property: "filename",
      message: `The file name "${name}" must match: ${patterns.values.join(" or ")}`,
      allowed: cap(patterns.values),
      source: patterns.source,
      level: level("pattern"),
    });
  const other = eff.filenameUnique && names ? names(path) : undefined;
  if (eff.filenameUnique && other !== undefined)
    out.push({
      path,
      code: "filename_not_unique",
      property: "filename",
      message: `Note names must be unique across the vault; another note has this name: ${other}`,
      values: [other],
      source: eff.filenameUnique.source,
      level: level("unique"),
    });
  return out;
}

/** `placement.allowed_types` and `placement.file_types` for one note of scalar type `type`, if any. */
function folderWarnings(
  eff: EffectiveConventions,
  path: string,
  type: string | undefined,
): ConventionWarning[] {
  const out: ConventionWarning[] = [];
  const level = eff.placementSeverity?.value ?? "warn";
  const types = eff.allowedTypes;
  if (types && type !== undefined && !types.values.includes(type))
    out.push({
      path,
      code: "type_not_allowed_here",
      property: "placement",
      type,
      message: `Notes of type "${type}" are not allowed in this folder; allowed: ${types.values.join(", ")}`,
      allowed: cap(types.values),
      source: types.source,
      level,
    });
  const name = fileName(path);
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const kinds = eff.fileTypes;
  if (kinds && !kinds.values.includes(extension))
    out.push({
      path,
      code: "file_type_not_allowed",
      property: "placement",
      message: `.${extension} files are not allowed in this folder; allowed: ${kinds.values.join(", ")}`,
      allowed: cap(kinds.values),
      source: kinds.source,
      level,
    });
  return out;
}

/** The warnings of the file-name and folder rules for one note. `type` is its scalar type, if any. */
export const namingWarnings = (
  eff: EffectiveConventions,
  path: string,
  type: string | undefined,
  names?: NameLookup,
): ConventionWarning[] => [...nameWarnings(eff, path, names), ...folderWarnings(eff, path, type)];

/** Note names and the paths that carry them. */
export class NoteNames {
  private readonly byName = new Map<string, Set<string>>();

  constructor(paths: Iterable<string> = []) {
    for (const path of paths) this.add(path);
  }

  add(path: string): void {
    const key = nameKey(path);
    const held = this.byName.get(key);
    if (held) held.add(path);
    else this.byName.set(key, new Set([path]));
  }

  /** The lookup over these names that leaves out `gone`, the notes about to move away. It answers
   *  with another note named like `path` (never `path` itself), if there is one. */
  excluding(gone: ReadonlySet<string>) {
    return (path: string): string | undefined => {
      for (const held of this.byName.get(nameKey(path)) ?? [])
        if (held !== path && !gone.has(held)) return held;
      return undefined;
    };
  }
}

/** Another readable note that has the name of a path, if any: the `filenames.unique` lookup. A check
 *  made without one gives no verdict on that rule. */
export type NameLookup = ReturnType<NoteNames["excluding"]>;

/** The names of every note the caller may read, by read_note's own decision (so a hard-linked note
 *  holds no name): one walk of the vault, so a caller keeps the result. */
export function readableNoteNames(
  root: string,
  acl: FolderAcl | undefined,
  grantedScopes: Iterable<string>,
): NoteNames {
  const readable = memoizedReadableResolved(acl, root, grantedScopes);
  const notes = drainSteps(walkVaultSteps(root, { extensions: [".md"] }));
  return new NoteNames(notes.map((e) => e.relPath).filter(readable));
}
