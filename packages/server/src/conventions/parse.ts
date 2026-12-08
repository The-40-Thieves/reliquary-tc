// Parse one SCHEMA.md layer's `conventions:` block. Never throws: a bad block is a warning and no
// layer, a bad entry is dropped with a warning and the rest of the block still counts.
import { MAX_SCAN_WARNINGS } from "../util/scan-caps";
import { parseNoteLenient } from "../vault/frontmatter";
import { assertCreatableName, normalizeVaultPath } from "../vault/paths";
import { compileFilenamePattern } from "./filename-pattern";
import { PARENT_PROPERTIES } from "./links";
import {
  CONVENTIONS_KEY,
  CONVENTIONS_VERSION,
  type ConventionsLayer,
  type ConventionsTypeLayer,
  type ParsedConventionsLayer,
  SEVERITIES,
  type Severity,
} from "./schema";
import { SCHEMA_LIMITS } from "./wiki-layout";

const KNOWN_TOP = new Set([
  "version",
  "inherit",
  "frontmatter",
  "searchable",
  "placement",
  "filenames",
  "links",
  "edits",
  "deletes",
]);
const KNOWN_DELETES = new Set(["archive_to", "severity"]);
const KNOWN_EDITS = new Set(["require_prev_hash", "severity"]);
const KNOWN_LINKS = new Set(["style", "dangling", "parent", "severity"]);
const KNOWN_FILENAMES = new Set(["pattern", "unique", "near_duplicate", "severity"]);
const KNOWN_PLACEMENT = new Set(["types", "severity", "allowed_types", "file_types"]);
const KNOWN_FRONTMATTER = new Set(["type_key", "required", "values", "severity", "types"]);
const KNOWN_TYPE = new Set(["required", "values", "severity"]);
/** Top-level keys of the legacy wiki schema (commit_wiki_page only). */
const LEGACY_KEYS = ["types", "properties"];
export const LEGACY_HINT =
  "types/properties apply only to commit_wiki_page in the wiki folder; add a conventions: block";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A map with no prototype, so no property name collides with an inherited one. */
const nullMap = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/** Text for a value: a string, number or boolean, trimmed and NFC-normalised; else undefined. */
export function scalarText(v: unknown): string | undefined {
  const s =
    typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : null;
  const t = s?.trim().normalize("NFC") ?? "";
  return t === "" ? undefined : t;
}

/** A list of scalar values (a lone scalar is a list of one). Absent: undefined. null: an explicit
 *  empty list, which is a removal marker. Bad entries are dropped with a warning. */
function textList(
  v: unknown,
  where: string,
  warnings: string[],
  max: number,
): string[] | undefined {
  if (v === undefined) return undefined;
  if (v === null) return [];
  if (isRecord(v)) {
    warnings.push(`${where} must be a list of values; ignored`);
    return undefined;
  }
  const items = Array.isArray(v) ? v : [v];
  // A literal empty list is the removal marker; a non-empty list is never one (see below).
  if (items.length === 0) return [];
  if (items.length > max) warnings.push(`${where}: only the first ${max} entries were read`);
  const out = new Set<string>();
  for (const item of items.slice(0, max)) {
    if (typeof item === "object" && item !== null) {
      warnings.push(`${where}: dropped a value that is not text, a number or a boolean`);
      continue;
    }
    const s = scalarText(item);
    if (s === undefined) {
      warnings.push(`${where}: ignored an empty value`);
      continue;
    }
    if (s.length > SCHEMA_LIMITS.textChars) {
      warnings.push(`${where}: ignored a value longer than ${SCHEMA_LIMITS.textChars} characters`);
      continue;
    }
    out.add(s);
  }
  // Every entry was dropped: the list sets no rule, so an inherited rule stays (undefined, not []).
  return out.size > 0 ? [...out] : undefined;
}

function parseValues(
  raw: unknown,
  where: string,
  out: Record<string, string[]>,
  warnings: string[],
): void {
  if (raw === undefined || raw === null) return;
  if (!isRecord(raw)) {
    warnings.push(`${where} must be a map of property -> allowed values; ignored`);
    return;
  }
  const entries = Object.entries(raw);
  if (entries.length > SCHEMA_LIMITS.properties)
    warnings.push(`${where}: only the first ${SCHEMA_LIMITS.properties} properties were read`);
  for (const [name, list] of entries.slice(0, SCHEMA_LIMITS.properties)) {
    if (name.length > SCHEMA_LIMITS.textChars) {
      warnings.push(
        `${where}: ignored a property name longer than ${SCHEMA_LIMITS.textChars} characters`,
      );
      continue;
    }
    const values = textList(list, `${where}.${name}`, warnings, SCHEMA_LIMITS.valuesPerProperty);
    if (values !== undefined) out[name] = values;
  }
}

/** `severity:` map of property -> warn | block | null. Text is trimmed and lower-cased; null is the
 *  removal marker. Anything else is dropped with a warning. */
function parseSeverity(
  raw: unknown,
  where: string,
  out: Record<string, Severity | null>,
  warnings: string[],
): void {
  if (raw === undefined || raw === null) return;
  if (!isRecord(raw)) {
    warnings.push(`${where} must be a map of property -> warn or block; ignored`);
    return;
  }
  const entries = Object.entries(raw);
  if (entries.length > SCHEMA_LIMITS.properties)
    warnings.push(`${where}: only the first ${SCHEMA_LIMITS.properties} properties were read`);
  for (const [name, level] of entries.slice(0, SCHEMA_LIMITS.properties)) {
    if (name.length > SCHEMA_LIMITS.textChars) {
      warnings.push(
        `${where}: ignored a property name longer than ${SCHEMA_LIMITS.textChars} characters`,
      );
      continue;
    }
    if (level === null) {
      out[name] = null;
      continue;
    }
    const text = scalarText(level)?.toLowerCase();
    const known = SEVERITIES.find((s) => s === text);
    if (known === undefined) warnings.push(`${where}.${name}: must be warn or block; dropped`);
    else out[name] = known;
  }
}

function parseTypes(raw: unknown, layer: ConventionsLayer, warnings: string[]): void {
  if (raw === undefined || raw === null) return;
  if (!isRecord(raw)) {
    warnings.push("`frontmatter.types` must be a map of type name -> rules; ignored");
    return;
  }
  const entries = Object.entries(raw);
  if (entries.length > SCHEMA_LIMITS.types)
    warnings.push(`\`frontmatter.types\`: only the first ${SCHEMA_LIMITS.types} types were read`);
  for (const [rawName, def] of entries.slice(0, SCHEMA_LIMITS.types)) {
    const name = scalarText(rawName);
    if (name === undefined) {
      warnings.push("`frontmatter.types`: ignored a type name that is empty");
      continue;
    }
    if (name.length > SCHEMA_LIMITS.textChars) {
      warnings.push(
        `\`frontmatter.types\`: ignored a type name longer than ${SCHEMA_LIMITS.textChars} characters`,
      );
      continue;
    }
    if (def === undefined || def === null) continue;
    if (!isRecord(def)) {
      warnings.push(`type "${name}": the rules must be a map; ignored`);
      continue;
    }
    for (const key of Object.keys(def))
      if (!KNOWN_TYPE.has(key))
        warnings.push(`type "${name}": \`${key}\` is not supported yet; ignored`);
    const t: ConventionsTypeLayer = { values: nullMap(), severity: nullMap() };
    const required = textList(
      def.required,
      `type "${name}" required`,
      warnings,
      SCHEMA_LIMITS.fieldsPerType,
    );
    if (required !== undefined) t.required = required;
    parseValues(def.values, `type "${name}" values`, t.values, warnings);
    parseSeverity(def.severity, `type "${name}" severity`, t.severity, warnings);
    layer.types[name] = t;
  }
}

function parsePlacement(raw: unknown, layer: ConventionsLayer, warnings: string[]): void {
  if (raw === undefined || raw === null) return;
  if (!isRecord(raw)) {
    warnings.push("`conventions.placement` must be a map; ignored");
    return;
  }
  for (const key of Object.keys(raw))
    if (!KNOWN_PLACEMENT.has(key))
      warnings.push(`\`conventions.placement.${key}\` is not supported yet; ignored`);
  if (raw.severity === null) layer.placementSeverity = null;
  else if (raw.severity !== undefined) {
    const level = SEVERITIES.find((s) => s === scalarText(raw.severity)?.toLowerCase());
    if (level === undefined) warnings.push("placement.severity: must be warn or block; dropped");
    else layer.placementSeverity = level;
  }
  const types = nullMap<string[]>();
  parseValues(raw.types, "placement.types", types, warnings);
  for (const [type, folders] of Object.entries(types)) {
    const name = scalarText(type);
    if (!name) continue;
    try {
      const normalized = folders.map(normalizeVaultPath);
      if (normalized.some((folder) => folder === "" || folder.includes("\0"))) throw new Error();
      layer.placement ??= nullMap();
      layer.placement[name] = [...new Set(normalized)];
    } catch {
      warnings.push(`placement.types.${type}: expected vault-relative folder paths; ignored`);
    }
  }
  parseFolderPlacement(raw, layer, warnings);
}

/** `placement.allowed_types` and `placement.file_types`: what the folder itself may hold. */
function parseFolderPlacement(
  raw: Record<string, unknown>,
  layer: ConventionsLayer,
  warnings: string[],
): void {
  const max = SCHEMA_LIMITS.types;
  const allowed = textList(raw.allowed_types, "placement.allowed_types", warnings, max);
  if (allowed !== undefined) layer.allowedTypes = allowed;
  const listed = textList(raw.file_types, "placement.file_types", warnings, max);
  if (listed === undefined) return;
  const extensions = new Set<string>();
  for (const entry of listed) {
    const ext = entry.toLowerCase().replace(/^\./, "");
    if (/^[a-z0-9_-]+$/.test(ext)) extensions.add(ext);
    else warnings.push(`placement.file_types: "${entry}" is not a file extension; dropped`);
  }
  // Every entry dropped: the list sets no rule, so an inherited one stays.
  if (listed.length === 0 || extensions.size > 0) layer.fileTypes = [...extensions];
}

/** `filenames:` the patterns a note's file name may match, whether names are unique across the
 *  vault, whether a created note's near-duplicate name is reported (warn only, no level), and the
 *  level of the first two (`severity: block`, or a map of pattern/unique to a level). */
function parseFilenames(raw: unknown, layer: ConventionsLayer, warnings: string[]): void {
  if (raw === undefined || raw === null) return;
  if (!isRecord(raw)) {
    warnings.push("`conventions.filenames` must be a map; ignored");
    return;
  }
  for (const key of Object.keys(raw))
    if (!KNOWN_FILENAMES.has(key))
      warnings.push(`\`conventions.filenames.${key}\` is not supported yet; ignored`);
  const where = "`conventions.filenames.pattern`";
  const patterns = textList(raw.pattern, where, warnings, SCHEMA_LIMITS.valuesPerProperty);
  if (patterns !== undefined) {
    const safe = patterns.filter((pattern) => {
      const compiled = compileFilenamePattern(pattern);
      if (!("error" in compiled)) return true;
      warnings.push(`filenames.pattern "${pattern}": ${compiled.error}; ignored`);
      return false;
    });
    // Every pattern refused: the list sets no rule, so an inherited one stays.
    if (patterns.length === 0 || safe.length > 0) layer.filenamePatterns = safe;
  }
  if (raw.unique === null || typeof raw.unique === "boolean") layer.filenameUnique = !!raw.unique;
  else if (raw.unique !== undefined)
    warnings.push("`conventions.filenames.unique` must be true or false; ignored");
  const near = raw.near_duplicate;
  if (near === null || typeof near === "boolean") layer.filenameNearDuplicate = near === true;
  else if (near !== undefined)
    warnings.push("`conventions.filenames.near_duplicate` must be true or false; ignored");
  const severity = groupSeverity(raw.severity, "filenames", "pattern/unique", warnings);
  if (severity !== undefined && Object.hasOwn(severity, "near_duplicate")) {
    delete severity.near_duplicate;
    warnings.push(
      "`conventions.filenames.severity.near_duplicate`: the rule only warns and takes no level; dropped",
    );
  }
  if (severity !== undefined && Object.keys(severity).length > 0) layer.filenameSeverity = severity;
}

/** The `severity:` of a rule group: one level for all its rules (`"*"`), or a map of rule to level.
 *  Undefined when it sets nothing. */
function groupSeverity(
  raw: unknown,
  group: string,
  rules: string,
  warnings: string[],
): Record<string, Severity | null> | undefined {
  const where = `\`conventions.${group}.severity\``;
  const severity = nullMap<Severity | null>();
  if (isRecord(raw)) parseSeverity(raw, where, severity, warnings);
  else if (raw === null) severity["*"] = null;
  else if (raw !== undefined) {
    const level = SEVERITIES.find((s) => s === scalarText(raw)?.toLowerCase());
    if (level !== undefined) severity["*"] = level;
    else warnings.push(`${where} must be warn or block, or a map of ${rules} to one; dropped`);
  }
  return Object.keys(severity).length > 0 ? severity : undefined;
}

/** `links:` the link syntax notes use for each other (`style: wikilink`), whether a link may point
 *  at no note (`dangling: false` forbids it), and the parent link every note needs (`parent: true`,
 *  or the properties it may sit in). `null` removes an inherited rule. */
function parseLinks(raw: unknown, layer: ConventionsLayer, warnings: string[]): void {
  if (raw === undefined || raw === null) return;
  if (!isRecord(raw)) {
    warnings.push("`conventions.links` must be a map; ignored");
    return;
  }
  for (const key of Object.keys(raw))
    if (!KNOWN_LINKS.has(key))
      warnings.push(`\`conventions.links.${key}\` is not supported yet; ignored`);
  if (raw.style === null) layer.linkStyle = null;
  else if (scalarText(raw.style)?.toLowerCase() === "wikilink") layer.linkStyle = "wikilink";
  else if (raw.style !== undefined)
    warnings.push("`conventions.links.style` must be wikilink; ignored");
  if (raw.dangling === null || typeof raw.dangling === "boolean")
    layer.danglingLinks = raw.dangling !== false;
  else if (raw.dangling !== undefined)
    warnings.push("`conventions.links.dangling` must be true or false; ignored");
  const parent =
    typeof raw.parent === "boolean"
      ? raw.parent
        ? PARENT_PROPERTIES
        : []
      : textList(raw.parent, "`conventions.links.parent`", warnings, SCHEMA_LIMITS.fieldsPerType);
  if (parent !== undefined) layer.linkParent = parent;
  const severity = groupSeverity(raw.severity, "links", "style/dangling/parent", warnings);
  if (severity !== undefined) layer.linkSeverity = severity;
}

/** `edits:` whether an edit of an existing note must carry the note's hash (`require_prev_hash:
 *  true`), and the level of that rule. `false` or `null` turns an inherited rule off. */
function parseEdits(raw: unknown, layer: ConventionsLayer, warnings: string[]): void {
  if (raw === undefined || raw === null) return;
  if (!isRecord(raw)) {
    warnings.push("`conventions.edits` must be a map; ignored");
    return;
  }
  for (const key of Object.keys(raw))
    if (!KNOWN_EDITS.has(key))
      warnings.push(`\`conventions.edits.${key}\` is not supported yet; ignored`);
  const required = raw.require_prev_hash;
  if (required === null || typeof required === "boolean") layer.editPrevHash = required === true;
  else if (required !== undefined)
    warnings.push("`conventions.edits.require_prev_hash` must be true or false; ignored");
  const severity = groupSeverity(raw.severity, "edits", "require_prev_hash", warnings);
  if (severity !== undefined) layer.editSeverity = severity;
}

/** The vault-relative folder `archive_to` names, or undefined when it is not one inside the vault
 *  or holds a name the server refuses to create: the move the rule asks for could never be made. */
function archiveFolder(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > SCHEMA_LIMITS.textChars) return undefined;
  try {
    const folder = normalizeVaultPath(raw.trim().normalize("NFC"));
    for (const segment of folder.split("/")) assertCreatableName(segment, folder);
    return folder === "" ? undefined : folder;
  } catch {
    return undefined;
  }
}

/** `deletes:` the folder a note is moved to instead of being deleted (`archive_to: Archive`), and
 *  the level of that rule. `false` or `null` turns an inherited rule off. */
function parseDeletes(raw: unknown, layer: ConventionsLayer, warnings: string[]): void {
  if (raw === undefined || raw === null) return;
  if (!isRecord(raw)) {
    warnings.push("`conventions.deletes` must be a map; ignored");
    return;
  }
  for (const key of Object.keys(raw))
    if (!KNOWN_DELETES.has(key))
      warnings.push(`\`conventions.deletes.${key}\` is not supported yet; ignored`);
  const to = raw.archive_to;
  const folder = archiveFolder(to);
  if (to === null || to === false) layer.deleteArchive = null;
  else if (folder !== undefined) layer.deleteArchive = folder;
  else if (to !== undefined)
    warnings.push(
      "`conventions.deletes.archive_to` must be a folder path inside the vault that a note can be moved into; ignored",
    );
  const severity = groupSeverity(raw.severity, "deletes", "archive_to", warnings);
  if (severity !== undefined) layer.deleteSeverity = severity;
}

/** Parse one SCHEMA.md's text. `path` is recorded on the layer and is diagnostic-only. Warnings are
 *  capped at the scan cap, so a cached layer stays small whatever the file holds. */
export function parseConventionsLayer(text: string, path: string): ParsedConventionsLayer {
  const parsed = parseLayer(text, path);
  if (parsed.warnings.length <= MAX_SCAN_WARNINGS) return parsed;
  return {
    ...parsed,
    warnings: parsed.warnings.slice(0, MAX_SCAN_WARNINGS),
    warningsOmitted: parsed.warnings.length - MAX_SCAN_WARNINGS,
  };
}

function parseLayer(text: string, path: string): ParsedConventionsLayer {
  const none = (warnings: string[] = [], legacyOnly = false): ParsedConventionsLayer => ({
    layer: null,
    warnings,
    legacyOnly,
  });
  if (Buffer.byteLength(text, "utf8") > SCHEMA_LIMITS.fileBytes)
    return none([`conventions not read: the file is larger than ${SCHEMA_LIMITS.fileBytes} bytes`]);
  const note = parseNoteLenient(text, path);
  if (note.yamlError) return none([`conventions not read: ${note.yamlError.message}`]);
  const fm = note.frontmatter;
  if (!note.hasFrontmatter || fm === null) return none();
  if (!Object.hasOwn(fm, CONVENTIONS_KEY))
    return none(
      [],
      LEGACY_KEYS.some((k) => Object.hasOwn(fm, k)),
    );
  const block = fm[CONVENTIONS_KEY];
  if (!isRecord(block)) return none(["`conventions` must be a map; ignored"]);

  const warnings: string[] = [];
  for (const key of Object.keys(block))
    if (!KNOWN_TOP.has(key)) warnings.push(`\`conventions.${key}\` is not supported yet; ignored`);
  const version = block.version === undefined ? 1 : block.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1)
    return none([
      ...warnings,
      "`conventions.version` must be a whole number; the layer is ignored",
    ]);
  if (version > CONVENTIONS_VERSION)
    return none([
      ...warnings,
      `written for conventions version ${version}; this server reads version ${CONVENTIONS_VERSION}, so the layer is ignored`,
    ]);
  if (block.inherit !== undefined && typeof block.inherit !== "boolean")
    warnings.push("`conventions.inherit` must be true or false; read as true");

  const layer: ConventionsLayer = {
    path,
    version,
    inherit: typeof block.inherit === "boolean" ? block.inherit : true,
    values: nullMap(),
    severity: nullMap(),
    types: nullMap(),
  };
  parseFilenames(block.filenames, layer, warnings);
  parseLinks(block.links, layer, warnings);
  parseEdits(block.edits, layer, warnings);
  parseDeletes(block.deletes, layer, warnings);
  if (block.placement !== undefined) parsePlacement(block.placement, layer, warnings);
  const frontmatter = block.frontmatter;
  const searchable = textList(
    block.searchable,
    "`conventions.searchable`",
    warnings,
    SCHEMA_LIMITS.fieldsPerType,
  );
  if (searchable !== undefined) layer.searchable = searchable;
  if (frontmatter !== undefined && frontmatter !== null && !isRecord(frontmatter)) {
    warnings.push("`conventions.frontmatter` must be a map; ignored");
  } else if (isRecord(frontmatter)) {
    for (const key of Object.keys(frontmatter))
      if (!KNOWN_FRONTMATTER.has(key))
        warnings.push(`\`conventions.frontmatter.${key}\` is not supported yet; ignored`);
    if (frontmatter.type_key !== undefined) {
      const key = scalarText(frontmatter.type_key);
      if (key === undefined)
        warnings.push("`conventions.frontmatter.type_key` must be text; ignored");
      else layer.typeKey = key;
    }
    const required = textList(
      frontmatter.required,
      "`conventions.frontmatter.required`",
      warnings,
      SCHEMA_LIMITS.fieldsPerType,
    );
    if (required !== undefined) layer.required = required;
    parseValues(frontmatter.values, "`conventions.frontmatter.values`", layer.values, warnings);
    parseSeverity(
      frontmatter.severity,
      "`conventions.frontmatter.severity`",
      layer.severity,
      warnings,
    );
    parseTypes(frontmatter.types, layer, warnings);
  }
  return { layer, warnings, legacyOnly: false };
}
