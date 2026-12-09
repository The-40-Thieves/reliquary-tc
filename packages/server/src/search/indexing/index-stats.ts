// The zeroed IndexStats a pass starts from. Apart from the walk size and the capability flags, every
// counter begins at 0 and every list empty.
import type { IndexStats } from "./types";

export function newIndexStats(
  notesSeen: number,
  caps: { hasVec: boolean; hasFts: boolean },
  provider: { id: string; dimensions: number },
): IndexStats {
  return {
    notes_seen: notesSeen,
    notes_indexed: 0,
    chunks_upserted: 0,
    chunks_deleted: 0,
    chunks_unchanged: 0,
    edges_inserted: 0,
    edges_deleted: 0,
    secrets_skipped: 0,
    vec_enabled: caps.hasVec,
    fts_enabled: caps.hasFts,
    notes_upserted: 0,
    notes_deleted: 0,
    notes_embed_failed: 0,
    chunks_dedup_reused: 0,
    chunks_dedup_unresolved: 0,
    embed_batch_rejections: 0,
    notes_stale_skipped: 0,
    notes_epoch_stale_skipped: 0,
    notes_frontmatter_failed: 0,
    frontmatter_failures: [],
    notes_read_refused: 0,
    notes_read_failed: 0,
    read_refusals: [],
    notes_placeholder_skipped: 0,
    model: provider.id,
    dimensions: provider.dimensions,
  };
}
