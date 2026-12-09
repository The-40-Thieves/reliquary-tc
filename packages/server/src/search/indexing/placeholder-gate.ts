// Keeps an index pass from downloading online-only cloud files (iCloud dataless, OneDrive Files
// On-Demand). The pass asks for the walk's placeholder flags in one batched metadata call
// (vault/cloud-placeholders.ts) and skips the flagged notes before anything reads them.
//
// A skipped note is not a deleted note. It stays in the walk, so the stale-path sweep leaves its
// chunks and notes row alone, and the edges it wrote are carried into this pass's desired set
// (keepEdges), because the pass has no links to recompute them from. Everything stored for it is as
// old as its last read and catches up on the first pass that finds the file local again.
//
// `indexing.cloudPlaceholders: "download"` turns the gate off: no metadata call, every note read.
import { join } from "node:path";
import {
  cloudPlaceholderDetection,
  detectCloudPlaceholders,
  hostHasCloudPlaceholders,
} from "../../vault/cloud-placeholders";
import type { DesiredEdge, EdgeProvenance, EdgeType } from "../edges";
import type { IndexStats, IndexVaultArgs } from "./types";

/** Walk entries tagged per metadata call on the streaming walk, which has no full list up front. */
const STREAM_BATCH = 256;

export interface PlaceholderGate {
  /** The eager walk: one metadata call for every note of the pass. */
  scan(rels: readonly string[]): void;
  /** The streaming walk: the same entries, tagged a batch at a time before they are yielded. */
  stream<T extends { relPath: string }>(walk: AsyncIterable<T>): AsyncIterable<T>;
  /** True, and counted in the pass's stats, when `rel` is a placeholder the pass must not read. */
  skip(rel: string): boolean;
  /** `desired` plus the stored edges the skipped notes wrote, less any that touch an `excluded`
   *  note: the graph omits index-excluded notes, and a stored row may predate the exclusion. */
  keepEdges(desired: DesiredEdge[], excluded: ReadonlySet<string>): DesiredEdge[];
  /** The notes skipped so far. */
  readonly skipped: ReadonlySet<string>;
}

/** What the undetected warning reads: whether a compiled module answers, the platform, and
 *  whether the line was already written. Tests pass their own; a pass uses the process's. */
export interface PlaceholderHost {
  detection: boolean;
  platform: string;
  warned: boolean;
}

const processHost: PlaceholderHost = {
  detection: cloudPlaceholderDetection,
  platform: process.platform,
  warned: false,
};

/** Says once per process that placeholders cannot be told apart on a host that has them. */
function warnWhenUndetected(host: PlaceholderHost): void {
  if (host.warned || host.detection) return;
  if (!hostHasCloudPlaceholders(host.platform)) return;
  host.warned = true;
  process.stderr.write(
    "[index] online-only cloud files (iCloud, OneDrive) are not detected without the compiled native module: indexing reads them, which downloads them\n",
  );
}

interface EdgeRow {
  source_path: string;
  target_path: string;
  edge_type: EdgeType;
  provenance: EdgeProvenance;
}

/** The stored wikilink-layer rows a skipped note wrote: its forward and unresolved rows, and the
 *  reverse rows that point back at it. Told apart by provenance, which records the first writer of a
 *  row only: where two notes link each other, a row is kept or dropped with whichever wrote it first. */
function storedEdgesOf(
  pass: Pick<IndexVaultArgs, "db" | "vaultId">,
  skipped: ReadonlySet<string>,
): DesiredEdge[] {
  const rows = pass.db
    .prepare(
      "SELECT source_path, target_path, edge_type, provenance FROM vault_edges WHERE vault_id = ? AND edge_type IN ('links_to', 'unresolved', 'property_link')",
    )
    .all(pass.vaultId) as EdgeRow[];
  return rows.filter((r) =>
    r.provenance.endsWith("_reverse") ? skipped.has(r.target_path) : skipped.has(r.source_path),
  );
}

export function createPlaceholderGate(
  args: Pick<
    IndexVaultArgs,
    "db" | "vaultId" | "root" | "cloudPlaceholders" | "detectPlaceholders"
  >,
  stats: IndexStats,
  host: PlaceholderHost = processHost,
): PlaceholderGate {
  const enabled = args.cloudPlaceholders !== "download";
  const detect = args.detectPlaceholders ?? detectCloudPlaceholders;
  if (enabled && args.detectPlaceholders === undefined) warnWhenUndetected(host);
  const flagged = new Set<string>();
  const skipped = new Set<string>();
  const scan = (rels: readonly string[]): void => {
    if (!enabled || rels.length === 0) return;
    const flags = detect(rels.map((rel) => join(args.root, rel)));
    rels.forEach((rel, i) => {
      if (flags.at(i) === true) flagged.add(rel);
    });
  };
  return {
    scan,
    async *stream<T extends { relPath: string }>(walk: AsyncIterable<T>): AsyncIterable<T> {
      let pending: T[] = [];
      for await (const entry of walk) {
        pending.push(entry);
        if (pending.length < STREAM_BATCH) continue;
        scan(pending.map((e) => e.relPath));
        yield* pending;
        pending = [];
      }
      scan(pending.map((e) => e.relPath));
      yield* pending;
    },
    skip(rel) {
      if (!flagged.has(rel)) return false;
      skipped.add(rel);
      stats.notes_placeholder_skipped = skipped.size;
      return true;
    },
    keepEdges(desired, excluded) {
      if (skipped.size === 0) return desired;
      const kept = storedEdgesOf(args, skipped).filter(
        (e) => !excluded.has(e.source_path) && !excluded.has(e.target_path),
      );
      return [...desired, ...kept];
    },
    skipped,
  };
}
