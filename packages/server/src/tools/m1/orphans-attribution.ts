// find_orphans include_attribution: who last wrote each orphan, read from the write provenance
// chain. Gated exactly like get_provenance: the read:provenance scope, and read_note's own
// decision (the symlink-resolved target) for every path looked up. A caller without the scope
// gets a warning in place of the data, never an error.
import { grantsAll } from "@the-40-thieves/reliquary-tc-shared";
import { z } from "zod";
import type { CallerContext } from "../../mcp/registry";
import {
  canonicalRecordPath,
  type LastWrites,
  lastWritesSteps,
} from "../../provenance/last-writer";
import { DEFAULT_MAX_SCAN_ROWS } from "../../provenance/query";
import type { ProvenanceBody } from "../../provenance/types";
import { drainYielding } from "../../util/scan-steps";
import { memoizedReadableResolved } from "../../vault/acl-read-filter";
import type { M1Deps } from "./shared";

const writerShape = {
  /** The principal: token-verified, or a label nobody proved (stdio, `auth.mode: none`). */
  writer: z.string().nullable(),
  writer_source: z.enum(["verified", "unauthenticated"]).nullable(),
  /** What the client said about itself (agent, else client name). Can be false. */
  agent: z.string().nullable(),
};

const AttributionRow = z.object({
  path: z.string(),
  written_at: z.string().nullable(),
  tool: z.string().nullable(),
  ...writerShape,
});

export const WriterCounts = z.array(z.object({ ...writerShape, count: z.number().int() }));

/** Spread into find_orphans' output. Both keys are absent unless include_attribution was set. */
export const attributionShape = {
  attribution: z.array(AttributionRow).optional(),
  attribution_warning: z.string().optional(),
};

type Writer = { [K in keyof typeof writerShape]: z.infer<(typeof writerShape)[K]> };
type WriterCount = z.infer<typeof WriterCounts>[number];
type Row = z.infer<typeof AttributionRow>;

const NOBODY: Writer = { writer: null, writer_source: null, agent: null };
const NO_SCOPE =
  "attribution left out: it needs the read:provenance scope, as get_provenance does.";
const TRUNCATED =
  "attribution stopped at the provenance row budget (provenance.query.maxScanRows): a null writer may be a write older than the rows examined.";

function writerOf(body: ProvenanceBody): Writer {
  const agent = body.self_reported.agent ?? body.self_reported.client?.name ?? null;
  const verified = body.verified.principal;
  if (verified !== undefined) return { writer: verified, writer_source: "verified", agent };
  const claimed = body.unauthenticated.principal;
  if (claimed !== undefined) return { writer: claimed, writer_source: "unauthenticated", agent };
  return { ...NOBODY, agent };
}

/** `writer` and `rows` are absent when the caller may not see provenance. */
export type Attribution = Partial<ReturnType<typeof lookupsOver>> & {
  /** Why the data is missing or partial; absent when it is complete. */
  warning?: string;
};

function lookupsOver(scan: LastWrites) {
  const hit = (path: string) => scan.found.get(canonicalRecordPath(path) ?? "") ?? null;
  return {
    writer: (path: string): Writer => {
      const w = hit(path);
      return w ? writerOf(w.body) : NOBODY;
    },
    rows: (page: readonly string[]): Row[] =>
      page.map((path) => {
        const w = hit(path);
        return w
          ? {
              path,
              written_at: new Date(w.ts).toISOString(),
              tool: w.body.tool,
              ...writerOf(w.body),
            }
          : { path, written_at: null, tool: null, ...NOBODY };
      }),
  };
}

function attributionOver(scan: LastWrites): Attribution {
  return { ...(scan.scanTruncated ? { warning: TRUNCATED } : {}), ...lookupsOver(scan) };
}

/** The last recorded write of each of `paths`, as this caller may see it. One bounded pass over
 *  the chain however many paths are asked for. */
export async function loadAttribution(
  deps: Pick<M1Deps, "provenanceMaxScanRows">,
  ctx: Pick<CallerContext, "db" | "acl" | "grantedScopes" | "signal">,
  vault: { id: string; root: string },
  paths: readonly string[],
): Promise<Attribution> {
  if (!grantsAll(ctx.grantedScopes, ["read:provenance"])) return { warning: NO_SCOPE };
  const readable = memoizedReadableResolved(ctx.acl, vault.root, ctx.grantedScopes);
  const scan = await drainYielding(
    lastWritesSteps(ctx.db, {
      vaultId: vault.id,
      paths: paths.filter(readable),
      maxScanRows: deps.provenanceMaxScanRows ?? DEFAULT_MAX_SCAN_ROWS,
    }),
    ctx.signal,
  );
  return attributionOver(scan);
}

/** Per-group tally of writers; `out()` lists them biggest first, unattributed notes last. */
export class WriterTally {
  private readonly counts = new Map<string, WriterCount>();

  add(w: Writer): void {
    const key = JSON.stringify([w.writer, w.writer_source, w.agent]);
    const slot = this.counts.get(key) ?? { ...w, count: 0 };
    slot.count += 1;
    this.counts.set(key, slot);
  }

  out(): WriterCount[] {
    const rank = (c: WriterCount): string =>
      c.writer === null ? "￿" : `${c.writer}\u0000${c.agent ?? ""}`;
    return [...this.counts.values()].sort(
      (a, b) => b.count - a.count || (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0),
    );
  }
}
