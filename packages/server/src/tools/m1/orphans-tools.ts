// find_orphans (Domain 5, links): notes nothing else links to. Split out of links-tools.ts, which
// sat at the 700-line ceiling; its shared deps come straight from their own modules, so this file
// and links-tools.ts never import each other.
import { VaultId, VaultPath } from "@the-40-thieves/reliquary-tc-shared";
import { z } from "zod";
import type { CallerContext, ToolDefinition } from "../../mcp/registry";
import { DEFAULT_SCAN_LIMIT, nextOffsetCursor, offsetOf } from "../../util/paginate";
import { drainYielding, type ScanSteps } from "../../util/scan-steps";
import { readEnumerationUnrestricted } from "../../vault/acl-read-filter";
import { statNote } from "../../vault/notes-io";
import { normalizeVaultPath, resolveVaultPath } from "../../vault/paths";
import { readRefusalShape } from "../read-refusals";
import { ScanWarnings, scanWarningsShape } from "../scan-warnings";
import { scanOrphansSteps } from "../wiki-scan";
import { defineTool } from "./define";
import {
  type Attribution,
  attributionShape,
  loadAttribution,
  WriterCounts,
  WriterTally,
} from "./orphans-attribution";
import {
  firstSeenCursor,
  firstSeenInput,
  firstSeenOutput,
  firstSeenShape,
  type OrphanQuery,
  recordFirstSeen,
} from "./orphans-first-seen";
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
    /** include_attribution only: the last recorded writer of each orphan in the group, counted. */
    writers: WriterCounts.optional(),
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
  writer?: Attribution["writer"],
): ScanSteps<FolderGroup[]> {
  const groups = new Map<string, FolderGroup>();
  const tallies = new Map<string, WriterTally>();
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
    if (writer) {
      const tally = tallies.get(key) ?? new WriterTally();
      tally.add(writer(p));
      tallies.set(key, tally);
    }
  }
  for (const [key, tally] of tallies) (groups.get(key) as FolderGroup).writers = tally.out();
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
  ...attributionShape,
  ...firstSeenShape,
  /** Set only from the caller's own grants: its read access does not cover the whole vault. */
  scope_limited: z.literal(true).optional(),
});

/** The optional parts of the answer: groups, attribution and the scope hint. Groups cover the
 *  whole result, so their writer counts do too; the attribution rows cover the page. */
async function extrasFor(
  deps: M1Deps,
  ctx: CallerContext,
  v: { id: string; root: string },
  input: { group_by?: "folder" | "folder_pattern" | undefined; include_attribution: boolean },
  orphans: string[],
  page: string[],
): Promise<Pick<z.infer<typeof FindOrphansOutput>, "groups" | "scope_limited" | AttributionKey>> {
  const grouped = input.group_by !== undefined;
  const attribution = input.include_attribution
    ? await loadAttribution(deps, ctx, v, grouped ? orphans : page)
    : undefined;
  const steps = groupByFolderSteps(
    v.root,
    orphans,
    input.group_by === "folder_pattern",
    attribution?.writer,
  );
  return {
    ...(grouped ? { groups: await drainYielding(steps, ctx.signal) } : {}),
    ...(attribution?.rows ? { attribution: attribution.rows(page) } : {}),
    ...(attribution?.warning ? { attribution_warning: attribution.warning } : {}),
    ...(readEnumerationUnrestricted(ctx.acl, ctx.grantedScopes) ? {} : { scope_limited: true }),
  };
}

type AttributionKey = keyof typeof attributionShape;

/** The caller's orphans: only notes its read ACL covers are candidates or link sources. */
function scanFor(
  v: ReturnType<M1Deps["vaultRegistry"]["resolve"]>,
  ctx: CallerContext,
  input: OrphanQuery,
  warnings: ScanWarnings,
): Promise<string[]> {
  const scope = {
    root: v.root,
    acl: ctx.acl,
    grantedScopes: ctx.grantedScopes,
    wikiFolder: v.wikiFolder,
    wikiFolders: v.wikiFolders,
    rawFolders: v.rawFolders,
    caseInsensitive: v.caseInsensitive,
  };
  const steps = scanOrphansSteps(scope, warnings, {
    folder: input.folder,
    requireNoOutgoing: input.require_no_outgoing,
    exclude: input.exclude,
    ignoreLinkSources: input.ignore_link_sources,
  });
  return drainYielding(steps, ctx.signal);
}

export function buildOrphansTools(deps: M1Deps): ToolDefinition[] {
  return [
    defineTool({
      name: "find_orphans",
      domain: "links",
      description:
        "Find notes that nothing else links to (optionally also requiring no outgoing links); a link in a property counts. A note whose frontmatter is not valid YAML does not fail the scan: its body is still read and it is named in `warnings`. group_by=folder adds `groups`: the orphan count and oldest/newest mtime per top-level folder, over the whole result. include_attribution adds `attribution`: for each orphan on the returned page, the last write this server recorded (written_at, tool, writer, and agent as the client reported it), or nulls when none was recorded; with group_by each group also gets `writers`, a count per writer. It needs read:provenance; without it the call still succeeds and `attribution_warning` says so. scope_limited=true means your read access does not cover the whole vault: links from notes you cannot read are not counted, so some results may not be real orphans.",
      inputSchema: z
        .object({
          vault: VaultId,
          folder: VaultPath.optional(),
          limit: z.number().int().positive().max(5000).default(DEFAULT_SCAN_LIMIT),
          cursor: z.string().optional(),
          require_no_outgoing: z.boolean().default(false),
          include_attribution: z
            .boolean()
            .default(false)
            .describe("Add the last recorded writer and write time per orphan on the page."),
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
          ...firstSeenInput,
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
        const query = { ...input, folder: sub };
        const scanned = await scanFor(v, ctx, query, warnings);
        const orphans = baseline ? scanned.filter((p) => !baseline.has(p)) : scanned;
        const skip = offsetOf(input.cursor);
        const page = orphans.slice(skip, skip + input.limit);
        const truncated = orphans.length > skip + input.limit;
        const next = nextOffsetCursor(skip, page.length, truncated);
        const tracked = input.include_first_seen || input.new_since !== undefined;
        // The ledger takes the scan, not the filtered result: previous_orphans is a view of it.
        const ledger = tracked
          ? recordFirstSeen(
              ctx.db,
              {
                vaultId: v.id,
                caller: ctx.caller,
                now: ctx.now?.() ?? Date.now(),
                query,
                newSince: input.new_since,
                cursor: input.cursor,
              },
              scanned,
            )
          : undefined;
        return {
          ...warnings.out(),
          ...warnings.refusals.out(),
          vault: v.id,
          total: orphans.length,
          truncated,
          next_cursor: ledger ? firstSeenCursor(next, ledger) : next,
          orphans: page,
          ...(await extrasFor(deps, ctx, v, input, orphans, page)),
          ...(tracked ? firstSeenOutput(ledger, orphans, page) : {}),
        };
      },
    }),
  ];
}
