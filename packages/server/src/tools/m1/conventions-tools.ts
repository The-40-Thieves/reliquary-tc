// get_conventions (domain metadata): the vault conventions that apply to a note or folder. The
// SCHEMA.md layers on its ancestor chain that carry a `conventions:` block, root first, and the merged
// rules they set, each with the layer it came from. A layer the caller cannot read is left out, never
// reported as denied. start_session reuses the root layer through rootConventionsFor.
import {
  grantsAll,
  ReliquaryTcError,
  VaultId,
  VaultPath,
} from "@the-40-thieves/reliquary-tc-shared";
import { z } from "zod";
import { type ConventionsScope, resolveConventions } from "../../conventions/resolve";
import {
  type EffectiveConventions,
  SEVERITIES,
  type SourcedSeverity,
  type SourcedValues,
} from "../../conventions/schema";
import { pagingOf } from "../../mcp/byte-page";
import type { CallerContext, ToolDefinition } from "../../mcp/registry";
import { ResponseFormatInput, resolveResponseFormat } from "../../util/response-format";
import { normalizeVaultPath } from "../../vault/paths";
import { WIKI_SCHEMA_FILE } from "../m7/knowledge/wiki-schema";
import { defineTool } from "./define";
import type { M1Deps } from "./shared";

type ResolvedVault = ReturnType<M1Deps["vaultRegistry"]["resolve"]>;

/** The scope a caller's conventions are read under: the caller's own ACL, never a cached one. */
export function conventionsScopeOf(
  v: ResolvedVault,
  ctx: Pick<CallerContext, "acl" | "grantedScopes">,
  searchable?: string[],
): ConventionsScope {
  return {
    searchable,
    vaultId: v.id,
    root: v.root,
    acl: ctx.acl,
    grantedScopes: ctx.grantedScopes,
    wikiFolders: v.wikiFolders,
    rawFolders: v.rawFolders,
    caseInsensitive: v.caseInsensitive,
  };
}

/** The note path whose ancestor chain is the one asked about: a folder `a/b` probes `a/b/_.md`, the
 *  vault root probes `_.md`, and a note path stands for itself. Only its ancestors are ever read. */
function probeOf(rel: string): string {
  if (rel === "") return "_.md";
  return rel.endsWith(".md") ? rel : `${rel}/_.md`;
}

const SourcedList = z.object({ values: z.array(z.string()), source: z.string().optional() });

const SourcedLevel = z.object({ value: z.enum(SEVERITIES), source: z.string().optional() });

const Rules = z.object({
  required: SourcedList.optional(),
  values: z.record(z.string(), SourcedList),
  severity: z.record(z.string(), SourcedLevel).optional(),
});

/** The merged rules. `source` is present in the detailed form only; concise keeps the values. */
export const EffectiveConventionsOutput = Rules.extend({
  filenames: z
    .object({
      pattern: SourcedList.optional(),
      unique: z.object({ value: z.boolean(), source: z.string().optional() }).optional(),
      near_duplicate: z
        .object({ value: z.literal(true), source: z.string().optional() })
        .optional(),
      severity: z.record(z.string(), SourcedLevel).optional(),
    })
    .optional(),
  placement: z
    .object({
      types: z.record(z.string(), SourcedList),
      allowed_types: SourcedList.optional(),
      file_types: SourcedList.optional(),
      severity: SourcedLevel.optional(),
    })
    .optional(),
  links: z
    .object({
      style: z.object({ value: z.literal("wikilink"), source: z.string().optional() }).optional(),
      dangling: z.object({ value: z.literal(false), source: z.string().optional() }).optional(),
      parent: SourcedList.optional(),
      severity: z.record(z.string(), SourcedLevel).optional(),
    })
    .optional(),
  edits: z
    .object({
      require_prev_hash: z
        .object({ value: z.literal(true), source: z.string().optional() })
        .optional(),
      severity: z.record(z.string(), SourcedLevel).optional(),
    })
    .optional(),
  deletes: z
    .object({
      archive_to: z.object({ value: z.string(), source: z.string().optional() }).optional(),
      severity: z.record(z.string(), SourcedLevel).optional(),
    })
    .optional(),
  searchable: SourcedList.optional(),
  type_key: z.object({ value: z.string(), source: z.string().optional() }).optional(),
  types: z.record(z.string(), Rules),
});

const GetConventionsOutput = z.object({
  vault: z.string(),
  path: z.string(),
  layers: z
    .array(z.object({ path: z.string(), inherit: z.boolean(), version: z.number().int() }))
    .optional(),
  effective: EffectiveConventionsOutput,
  hint: z.string().optional(),
  file_warnings: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  file_warnings_omitted: z.number().int().optional(),
});

/** The effective rules in the wire shape. `withSource` false drops every `source` (concise). */
function effectiveOf(eff: EffectiveConventions, withSource: boolean, budget = Infinity) {
  const list = (s: SourcedValues) => (withSource ? s : { values: s.values });
  let listBytes = 0;
  // Charge list entries across all inherited rules before materializing the response.
  // The envelope and other fields are still checked by the registry's exact byte governor.
  const lists = (values: Record<string, SourcedValues>) => {
    const out: Record<string, ReturnType<typeof list>> = Object.create(null);
    for (const key in values) {
      if (!Object.hasOwn(values, key)) continue;
      const sourced = values[key];
      if (sourced === undefined) continue;
      const value = list(sourced);
      if (Number.isFinite(budget)) {
        listBytes +=
          Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(JSON.stringify(value));
        if (listBytes > budget)
          throw new ReliquaryTcError(
            "overflow",
            "effective convention lists exceed response budget",
            { limit: budget },
          );
      }
      out[key] = value;
    }
    return out;
  };
  const level = (s: SourcedSeverity) => (withSource ? s : { value: s.value });
  // Only when set, so a vault with no severity keeps today's exact output.
  const levels = (severity: Record<string, SourcedSeverity>) => {
    const shown = new Map<string, ReturnType<typeof level>>();
    for (const [rule, s] of Object.entries(severity)) shown.set(rule, level(s));
    return shown.size > 0 ? { severity: Object.fromEntries(shown) } : {};
  };
  const rules = (
    values: Record<string, SourcedValues>,
    required: SourcedValues | undefined,
    severity: Record<string, SourcedSeverity>,
  ) => ({
    ...(required ? { required: list(required) } : {}),
    values: lists(values),
    ...levels(severity),
  });
  const placement = lists(eff.placement ?? {});
  // The whole-list rules, charged against the same byte budget as the per-key lists.
  const whole = lists({
    ...(eff.filenamePatterns ? { pattern: eff.filenamePatterns } : {}),
    ...(eff.allowedTypes ? { allowed_types: eff.allowedTypes } : {}),
    ...(eff.fileTypes ? { file_types: eff.fileTypes } : {}),
    ...(eff.linkParent ? { parent: eff.linkParent } : {}),
  });
  const { pattern, parent, ...folder } = whole;
  const origin = (s: { source: string }) => (withSource ? s : {});
  const links = {
    ...(eff.linkStyle ? { style: { value: "wikilink" as const, ...origin(eff.linkStyle) } } : {}),
    ...(eff.linkDangling
      ? { dangling: { value: false as const, ...origin(eff.linkDangling) } }
      : {}),
    ...(eff.linkParent ? { parent } : {}),
    ...levels(eff.linkSeverity ?? {}),
  };
  const edits = {
    ...(eff.editPrevHash
      ? { require_prev_hash: { value: true as const, ...origin(eff.editPrevHash) } }
      : {}),
    ...levels(eff.editSeverity ?? {}),
  };
  const archive = eff.deleteArchive;
  const deletes = {
    ...(archive
      ? { archive_to: { value: archive.folder, ...origin({ source: archive.source }) } }
      : {}),
    ...levels(eff.deleteSeverity ?? {}),
  };
  const unique = eff.filenameUnique;
  const filenames = {
    ...(eff.filenamePatterns ? { pattern } : {}),
    ...(unique ? { unique: { value: true, ...(withSource ? unique : {}) } } : {}),
    ...(eff.filenameNearDuplicate
      ? { near_duplicate: { value: true as const, ...origin(eff.filenameNearDuplicate) } }
      : {}),
    ...levels(eff.filenameSeverity ?? {}),
  };
  return {
    ...(Object.keys(filenames).length > 0 ? { filenames } : {}),
    ...(Object.keys(placement).length + Object.keys(folder).length > 0
      ? {
          placement: {
            types: placement,
            ...folder,
            ...(eff.placementSeverity ? { severity: level(eff.placementSeverity) } : {}),
          },
        }
      : {}),
    ...(Object.keys(links).length > 0 ? { links } : {}),
    ...(Object.keys(edits).length > 0 ? { edits } : {}),
    ...(Object.keys(deletes).length > 0 ? { deletes } : {}),
    ...(eff.searchable ? { searchable: list(eff.searchable) } : {}),
    ...(eff.typeKeySource !== ""
      ? {
          type_key: {
            value: eff.typeKey,
            ...(withSource ? { source: eff.typeKeySource } : {}),
          },
        }
      : {}),
    ...rules(eff.values, eff.required, eff.severity),
    types: Object.fromEntries(
      Object.entries(eff.types).map(([t, r]) => [t, rules(r.values, r.required, r.severity)]),
    ),
  };
}

/** The root layer's effective rules in concise form, for start_session. Undefined unless the caller
 *  holds read:notes and the root SCHEMA.md carries a readable `conventions:` block. */
export function rootConventionsFor(
  v: ResolvedVault,
  ctx: Pick<CallerContext, "acl" | "grantedScopes">,
): z.infer<typeof EffectiveConventionsOutput> | undefined {
  if (!grantsAll(ctx.grantedScopes, ["read:notes"])) return undefined;
  const eff = resolveConventions(conventionsScopeOf(v, ctx), "_.md");
  if (!eff.layers.some((l) => l.path === WIKI_SCHEMA_FILE)) return undefined;
  return effectiveOf(eff, false);
}

export function buildConventionsTools(deps: M1Deps): ToolDefinition[] {
  return [
    defineTool({
      name: "get_conventions",
      domain: "metadata",
      description:
        "Return the vault conventions that apply to a note or folder: the SCHEMA.md layers that carry a conventions: block (root first, nearest last) and their merged rules (type key, required frontmatter, allowed values per property and per type), each with the layer it came from. Call it before creating or editing notes in a folder, to learn the required frontmatter and allowed values. Layers you cannot read are omitted. Domain: metadata. response_format=concise drops layers and every source.",
      inputSchema: z
        .object({ vault: VaultId, path: VaultPath.optional(), ...ResponseFormatInput })
        .strict(),
      outputSchema: GetConventionsOutput,
      requiredScopes: ["read:notes"],
      handler: (input, ctx) => {
        const v = deps.vaultRegistry.resolve(input.vault);
        const rel = input.path === undefined ? "" : normalizeVaultPath(input.path);
        const probe = probeOf(rel);
        const scope = conventionsScopeOf(v, ctx, deps.searchableFields);
        const eff = resolveConventions(scope, probe);
        const concise = resolveResponseFormat(input, deps.responseFormat) === "concise";
        return {
          vault: v.id,
          path: rel,
          ...(concise ? {} : { layers: eff.layers }),
          effective: effectiveOf(eff, !concise, pagingOf(deps.paging).budgetBytes()),
          ...(eff.layers.length === 0
            ? {
                hint: "No conventions apply here. To add them, put a conventions: block (version: 1) in a SCHEMA.md at the vault root or in this folder.",
              }
            : {}),
          ...(eff.fileWarnings.length > 0 ? { file_warnings: eff.fileWarnings } : {}),
          ...(eff.fileWarningsOmitted > 0
            ? { file_warnings_omitted: eff.fileWarningsOmitted }
            : {}),
        };
      },
    }),
  ];
}
