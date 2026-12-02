// find_orphans (Domain 5, links): notes nothing else links to. Split out of links-tools.ts, which
// sat at the 700-line ceiling; its shared deps come straight from their own modules, so this file
// and links-tools.ts never import each other.
import { VaultId, VaultPath } from "@the-40-thieves/reliquary-tc-shared";
import { z } from "zod";
import type { ToolDefinition } from "../../mcp/registry";
import { DEFAULT_SCAN_LIMIT, nextOffsetCursor, offsetOf } from "../../util/paginate";
import { drainYielding, type ScanSteps } from "../../util/scan-steps";
import { statNote } from "../../vault/notes-io";
import { normalizeVaultPath, resolveVaultPath } from "../../vault/paths";
import { readRefusalShape } from "../read-refusals";
import { ScanWarnings, scanWarningsShape } from "../scan-warnings";
import { scanOrphansSteps } from "../wiki-scan";
import { defineTool } from "./define";
import type { M1Deps } from "./shared";

/** group_by=folder: one entry per top-level folder ("/" for notes at the vault root). `oldest` and
 *  `newest` are the min and max filesystem mtime (ISO 8601) of its orphans; null only when no note
 *  in the group could be stat'd (deleted since the scan). */
const FolderGroups = z.array(
  z.object({
    folder: z.string(),
    pattern: z.enum(["date_prefix", "other"]).optional(),
    count: z.number().int(),
    oldest: z.string().nullable(),
    newest: z.string().nullable(),
  }),
);

type FolderGroup = z.infer<typeof FolderGroups>[number];

/** Orphans grouped by top-level folder, biggest group first. Computed over the whole result, not the
 *  page. ISO 8601 UTC strings compare in time order, so min and max are plain string comparisons.
 *  A step generator (one stat per step) so drainYielding hands the event loop back on large results. */
export function* groupByFolderSteps(
  root: string,
  orphans: string[],
  byPattern = false,
): ScanSteps<FolderGroup[]> {
  const groups = new Map<string, FolderGroup>();
  for (const p of orphans) {
    yield;
    const slash = p.indexOf("/");
    const folder = slash < 0 ? "/" : p.slice(0, slash);
    const stem = p.slice(p.lastIndexOf("/") + 1).replace(/\.md$/i, "");
    const pattern = /^\d{4}-\d{2}-\d{2}(?:$|[ ._-])/.test(stem) ? "date_prefix" : "other";
    const key = JSON.stringify(byPattern ? [folder, pattern] : [folder]);
    const mtime = statNote(resolveVaultPath(root, p))?.mtime ?? null;
    const g = groups.get(key) ?? {
      folder,
      ...(byPattern ? { pattern } : {}),
      count: 0,
      oldest: null,
      newest: null,
    };
    g.count += 1;
    if (mtime !== null) {
      if (g.oldest === null || mtime < g.oldest) g.oldest = mtime;
      if (g.newest === null || mtime > g.newest) g.newest = mtime;
    }
    groups.set(key, g);
  }
  return [...groups.values()].sort(
    (a, b) =>
      b.count - a.count ||
      (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0) ||
      (a.pattern ?? "").localeCompare(b.pattern ?? ""),
  );
}

const FindOrphansOutput = z.object({
  ...scanWarningsShape,
  ...readRefusalShape,
  vault: z.string(),
  total: z.number().int(),
  truncated: z.boolean(),
  next_cursor: z.string().nullable(),
  orphans: z.array(z.string()),
  groups: FolderGroups.optional(),
});

export function buildOrphansTools(deps: M1Deps): ToolDefinition[] {
  return [
    defineTool({
      name: "find_orphans",
      domain: "links",
      description:
        "Find notes that nothing else links to (optionally also requiring no outgoing links); a link in a property counts. A note whose frontmatter is not valid YAML does not fail the scan: its body is still read and it is named in `warnings`. group_by=folder adds `groups`: the orphan count and oldest/newest mtime per top-level folder, over the whole result.",
      inputSchema: z
        .object({
          vault: VaultId,
          folder: VaultPath.optional(),
          limit: z.number().int().positive().max(5000).default(DEFAULT_SCAN_LIMIT),
          cursor: z.string().optional(),
          require_no_outgoing: z.boolean().default(false),
          group_by: z
            .enum(["folder", "folder_pattern"])
            .optional()
            .describe(
              "Group by top-level folder, optionally splitting date-prefixed filenames from other names.",
            ),
          exclude: z
            .array(z.string())
            .max(64)
            .optional()
            .describe("Candidate paths to exempt (globs)."),
          ignore_link_sources: z
            .array(z.string())
            .max(64)
            .optional()
            .describe("Readable source paths whose links do not rescue orphans (globs)."),
          previous_orphans: z
            .array(VaultPath)
            .max(5000)
            .optional()
            .describe(
              "Complete prior orphan paths from the same scope. Return only paths absent from this supplied baseline.",
            ),
        })
        .strict(),
      outputSchema: FindOrphansOutput,
      requiredScopes: ["read:notes"],
      handler: async (input, ctx) => {
        const v = deps.vaultRegistry.resolve(input.vault);
        const sub = input.folder ? normalizeVaultPath(input.folder) : undefined;
        const warnings = new ScanWarnings();
        const baseline = input.previous_orphans
          ? new Set(input.previous_orphans.map(normalizeVaultPath))
          : undefined;
        const scanned = await drainYielding(
          scanOrphansSteps(
            {
              root: v.root,
              acl: ctx.acl,
              grantedScopes: ctx.grantedScopes,
              wikiFolder: v.wikiFolder,
              wikiFolders: v.wikiFolders,
              rawFolders: v.rawFolders,
              caseInsensitive: v.caseInsensitive,
            },
            warnings,
            {
              folder: sub,
              requireNoOutgoing: input.require_no_outgoing,
              exclude: input.exclude,
              ignoreLinkSources: input.ignore_link_sources,
            },
          ),
          ctx.signal,
        );
        const orphans = baseline ? scanned.filter((p) => !baseline.has(p)) : scanned;
        const groups =
          input.group_by !== undefined
            ? await drainYielding(
                groupByFolderSteps(v.root, orphans, input.group_by === "folder_pattern"),
                ctx.signal,
              )
            : undefined;
        const skip = offsetOf(input.cursor);
        const page = orphans.slice(skip, skip + input.limit);
        const truncated = orphans.length > skip + input.limit;
        return {
          ...warnings.out(),
          ...warnings.refusals.out(),
          vault: v.id,
          total: orphans.length,
          truncated,
          next_cursor: nextOffsetCursor(skip, page.length, truncated),
          orphans: page,
          ...(groups !== undefined ? { groups } : {}),
        };
      },
    }),
  ];
}
