// Vault conventions: the `conventions:` block of a SCHEMA.md layer, the merged rules a note is
// checked against, and the warning shape a result carries. The engine has no tool surface yet; the
// shapes here are the contract the tools that expose it will spread into their output schemas.
import { z } from "zod";
import type { RawFolders, WikiFolders } from "./wiki-layout";

/** The frontmatter key a SCHEMA.md layer opts in with. */
export const CONVENTIONS_KEY = "conventions";

/** The only `conventions.version` this server reads; a higher one is ignored with a warning. */
export const CONVENTIONS_VERSION = 1;

/** A note larger than this is not parsed for conventions (the bound the write check and lint_wiki share). */
export const NOTE_MAX_BYTES = 1024 * 1024;

/** How a violation is reported: `warn` only, or `block` a write that adds it (the gate is PR 3). */
export const SEVERITIES = ["warn", "block"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Per-type rules a layer sets. `undefined` = not set here; `[]` = removes the inherited rule. */
export interface ConventionsTypeLayer {
  required?: string[];
  values: Record<string, string[]>;
  /** Severity per property (`"*"` = default). `null` removes the inherited leaf. */
  severity: Record<string, Severity | null>;
}

/** One parsed SCHEMA.md layer. Keys are null-prototype maps: a property may be named `__proto__`. */
export interface ConventionsLayer {
  placement?: Record<string, string[]>;
  placementSeverity?: Severity | null;
  /** File-name patterns, any one of which a name may match; `[]` removes the inherited list. */
  filenamePatterns?: string[];
  /** Note names unique across the vault; `false` turns an inherited rule off. */
  filenameUnique?: boolean;
  /** `filenames.near_duplicate`: a created note's name is compared with the readable notes' names
   *  (near-names.ts); `false` turns an inherited rule off. Warn only: it takes no severity. */
  filenameNearDuplicate?: boolean;
  /** Severity of `pattern` and `unique` (`"*"` = both); `null` removes the inherited leaf. */
  filenameSeverity?: Record<string, Severity | null>;
  /** Note types allowed in the folder, and file extensions allowed in it; `[]` removes. */
  allowedTypes?: string[];
  fileTypes?: string[];
  /** `links.style`: the one link syntax notes may use for other notes; `null` removes. */
  linkStyle?: "wikilink" | null;
  /** `links.dangling`: `false` forbids a link to no note; `true` turns an inherited rule off. */
  danglingLinks?: boolean;
  /** `links.parent`: the properties a parent link may sit in; `[]` removes the inherited rule. */
  linkParent?: string[];
  /** Severity of `style`, `dangling` and `parent` (`"*"` = all); `null` removes the inherited leaf. */
  linkSeverity?: Record<string, Severity | null>;
  /** `edits.require_prev_hash`: an edit of an existing note carries its hash; `false` turns it off. */
  editPrevHash?: boolean;
  /** Severity of `require_prev_hash` (`"*"` = the group); `null` removes the inherited leaf. */
  editSeverity?: Record<string, Severity | null>;
  /** `deletes.archive_to`: the folder a note is moved to, not deleted; `null` turns it off. */
  deleteArchive?: string | null;
  /** Severity of `archive_to` (`"*"` = the group); `null` removes the inherited leaf. */
  deleteSeverity?: Record<string, Severity | null>;
  searchable?: string[];
  /** Vault-relative path of the SCHEMA.md this layer was read from. */
  path: string;
  version: number;
  inherit: boolean;
  /** Frontmatter property naming a page's type; `undefined` = not set by this layer. */
  typeKey?: string;
  /** Global required fields; `undefined` = not set here, `[]` = removes the inherited list. */
  required?: string[];
  /** Global allowed values per property; `[]` removes the inherited rule for that property. */
  values: Record<string, string[]>;
  /** Global severity per property (`"*"` = default); `null` removes the inherited leaf. */
  severity: Record<string, Severity | null>;
  types: Record<string, ConventionsTypeLayer>;
}

export interface ParsedConventionsLayer {
  layer: ConventionsLayer | null;
  warnings: string[];
  /** Warnings past the scan cap, counted and not kept. Absent when none were dropped. */
  warningsOmitted?: number;
  /** The file has legacy wiki `types`/`properties` and no `conventions:` block. */
  legacyOnly: boolean;
}

/** A merged rule and the layer that set it. */
export interface SourcedValues {
  values: string[];
  source: string;
}

/** A merged severity and the layer that set it. */
export interface SourcedSeverity {
  value: Severity;
  source: string;
}

export interface EffectiveTypeRules {
  required?: SourcedValues;
  values: Record<string, SourcedValues>;
  severity: Record<string, SourcedSeverity>;
}

export interface ConventionsFileWarning {
  path: string;
  message: string;
}

/** The merged rules that apply to one note, nearest layer winning per leaf key. */
export interface EffectiveConventions {
  placement?: Record<string, SourcedValues>;
  placementSeverity?: SourcedSeverity;
  filenamePatterns?: SourcedValues;
  /** Present when note names must be unique across the vault. */
  filenameUnique?: { source: string };
  /** Present when creating a note with a closely matching name is reported. */
  filenameNearDuplicate?: { source: string };
  filenameSeverity?: Record<string, SourcedSeverity>;
  allowedTypes?: SourcedValues;
  fileTypes?: SourcedValues;
  /** Present when links to notes must be wikilinks. */
  linkStyle?: { source: string };
  /** Present when a link must resolve to a note. */
  linkDangling?: { source: string };
  /** The properties a parent link may sit in, when every note needs a parent or index link. */
  linkParent?: SourcedValues;
  linkSeverity?: Record<string, SourcedSeverity>;
  /** Present when an edit of an existing note must carry the note's hash as prev_hash. */
  editPrevHash?: { source: string };
  editSeverity?: Record<string, SourcedSeverity>;
  /** Present when a note here is moved to `folder`, not deleted. */
  deleteArchive?: { folder: string; source: string };
  deleteSeverity?: Record<string, SourcedSeverity>;
  searchable?: SourcedValues;
  typeKey: string;
  typeKeySource: string;
  required?: SourcedValues;
  values: Record<string, SourcedValues>;
  /** Severity per property (`"*"` = default), nearest layer wins. */
  severity: Record<string, SourcedSeverity>;
  types: Record<string, EffectiveTypeRules>;
  wikiFolders: WikiFolders;
  rawFolders: RawFolders;
  /** The vault's filesystem case behavior, carried so the generated/raw/schema classification
   *  folds the way the vault resolves names (absent = the platform default). */
  caseInsensitive?: boolean | null | undefined;
  fileWarnings: ConventionsFileWarning[];
  /** File warnings past the scan cap: counted, not kept. */
  fileWarningsOmitted: number;
  /** The layers merged into `effective`, root first: a layer cut off by inherit:false is not one. */
  layers: Pick<ConventionsLayer, "path" | "inherit" | "version">[];
}

export const CONVENTION_CODES = [
  "missing_searchable",
  "missing_required",
  "value_not_allowed",
  "type_not_scalar",
  "value_not_scalar",
  "placement_not_allowed",
  "filename_pattern",
  "filename_not_unique",
  "filename_near_duplicate",
  "type_not_allowed_here",
  "file_type_not_allowed",
  "link_not_wikilink",
  "link_dangling",
  "link_parent_missing",
  "edit_without_prev_hash",
  "delete_not_archived",
] as const;

export const ConventionWarningSchema = z.object({
  path: z.string(),
  code: z.enum(CONVENTION_CODES),
  property: z.string().optional(),
  message: z.string(),
  values: z.array(z.string()).optional(),
  allowed: z.array(z.string()).optional(),
  type: z.string().optional(),
  source: z.string(),
  level: z.enum(SEVERITIES),
});

export type ConventionWarning = z.infer<typeof ConventionWarningSchema>;

/** Spread into a tool's output schema. The key is absent when the check was clean. */
export const conventionsResultShape = {
  conventions: z
    .object({
      warnings: z.array(ConventionWarningSchema).optional(),
      warnings_omitted: z.number().int().optional(),
      file_warnings: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
      file_warnings_omitted: z.number().int().optional(),
    })
    .optional(),
};
