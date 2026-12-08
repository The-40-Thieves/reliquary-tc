// An online-only cloud file (an iCloud dataless file, a OneDrive Files On-Demand placeholder) is
// downloaded by whatever reads it. The index pass asks for the walk's metadata in one batched call
// and skips every placeholder: never read, counted, and never treated as a deleted note. The
// metadata call is faked here (IndexVaultArgs.detectPlaceholders): a real placeholder needs a sync
// client, and the bit tests live with the native module.
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { indexVault } from "../src/search/indexer";
import { buildRepresentationManifest } from "../src/search/representation";
import { type M2Vault, makeM2Vault } from "./m2-helpers";

// Records every note the pass reads. The real read still runs.
const reads = vi.hoisted(() => ({ rels: [] as string[] }));
vi.mock("../src/vault/read-refusal", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/vault/read-refusal")>();
  return {
    ...real,
    readNoteOrRefusal: (root: string, rel: string) => {
      reads.rels.push(rel);
      return real.readNoteOrRefusal(root, rel);
    },
  };
});

const vaults: M2Vault[] = [];
afterEach(() => {
  for (const v of vaults.splice(0)) v.cleanup();
  reads.rels.length = 0;
});

/** Three notes on disk and an empty index; b links a (resolved) and nowhere (unresolved). */
function makeVault(): M2Vault {
  const v = makeM2Vault({
    files: {
      "n/a.md": "# A\n\nzebra alpha\n",
      "n/b.md": "# B\n\nzebra beta, see [[a]] and [[nowhere]]\n",
      "n/c.md": "# C\n\nzebra gamma\n",
    },
  });
  vaults.push(v);
  return v;
}

/** A metadata call that reports the given vault-relative notes as placeholders. */
const flagging = (v: M2Vault, ...rels: string[]) =>
  vi.fn((abs: readonly string[]) => abs.map((p) => rels.some((r) => p === join(v.root, r))));

function index(
  v: M2Vault,
  over: Partial<Parameters<typeof indexVault>[0]>,
): ReturnType<typeof indexVault> {
  return indexVault({
    db: v.db,
    provider: v.provider,
    representation: buildRepresentationManifest(v.provider, {}),
    vaultId: v.id,
    root: v.root,
    isReadable: () => true,
    ...over,
  });
}
const rowsOf = (v: M2Vault, sql: string): unknown[] => v.db.prepare(sql).all();
const CHUNKS_OF_B =
  "SELECT id, content_hash, content FROM chunks WHERE path = 'n/b.md' ORDER BY id";
const NOTE_ROW_OF_B = "SELECT path, content_hash FROM notes WHERE path = 'n/b.md'";
const EDGES_OF_B =
  "SELECT source_path, target_path, edge_type, provenance FROM vault_edges WHERE source_path = 'n/b.md' OR target_path = 'n/b.md' ORDER BY source_path, target_path, edge_type";

describe.each([false, true])(
  "cloud placeholders in an index pass (streaming walk: %s)",
  (streaming) => {
    const walk = { streaming };

    it("a placeholder is not read, is counted, and the other notes index", async () => {
      const v = makeVault();
      const stats = await index(v, { walk, detectPlaceholders: flagging(v, "n/b.md") });
      expect(reads.rels.sort()).toEqual(["n/a.md", "n/c.md"]);
      expect(stats.notes_placeholder_skipped).toBe(1);
      expect(stats.notes_indexed).toBe(2);
      expect(rowsOf(v, "SELECT DISTINCT path FROM chunks ORDER BY path")).toEqual([
        { path: "n/a.md" },
        { path: "n/c.md" },
      ]);
    });

    it("the metadata call is batched: one call carries every walked note", async () => {
      const v = makeVault();
      const detect = flagging(v);
      const stats = await index(v, { walk, detectPlaceholders: detect });
      expect(detect).toHaveBeenCalledTimes(1);
      expect([...(detect.mock.calls[0]?.[0] ?? [])].sort()).toEqual(
        ["n/a.md", "n/b.md", "n/c.md"].map((r) => join(v.root, r)),
      );
      expect(stats.notes_placeholder_skipped).toBe(0);
    });

    it("an indexed note that becomes a placeholder keeps its chunks, its notes row and its edges", async () => {
      const v = makeVault();
      await index(v, { walk, detectPlaceholders: flagging(v) });
      const before = {
        chunks: rowsOf(v, CHUNKS_OF_B),
        note: rowsOf(v, NOTE_ROW_OF_B),
        edges: rowsOf(v, EDGES_OF_B),
      };
      expect(before.chunks.length).toBeGreaterThan(0);
      expect(before.note.length).toBe(1);
      expect(before.edges.length).toBeGreaterThanOrEqual(3); // b -> a, a -> b (reverse), b -> nowhere

      // The bytes on disk no longer match the index, and the pass must not find that out.
      v.write("n/b.md", "# B\n\nrewritten, no links\n");
      reads.rels.length = 0;
      const stats = await index(v, { walk, detectPlaceholders: flagging(v, "n/b.md") });

      expect(reads.rels).not.toContain("n/b.md");
      expect(stats.notes_placeholder_skipped).toBe(1);
      expect(stats.notes_deleted).toBe(0);
      expect(stats.chunks_deleted).toBe(0);
      expect(stats.edges_deleted).toBe(0);
      expect(rowsOf(v, CHUNKS_OF_B)).toEqual(before.chunks);
      expect(rowsOf(v, NOTE_ROW_OF_B)).toEqual(before.note);
      expect(rowsOf(v, EDGES_OF_B)).toEqual(before.edges);
    });

    it('cloudPlaceholders: "download" reads the note and makes no metadata call', async () => {
      const v = makeVault();
      const detect = flagging(v, "n/b.md");
      const stats = await index(v, {
        walk,
        cloudPlaceholders: "download",
        detectPlaceholders: detect,
      });
      expect(detect).not.toHaveBeenCalled();
      expect(reads.rels).toContain("n/b.md");
      expect(stats.notes_placeholder_skipped).toBe(0);
      expect(stats.notes_indexed).toBe(3);
    });
  },
);

describe("a placeholder's edges", () => {
  it("an edge another note stopped writing is still removed, the placeholder's own stay", async () => {
    const v = makeVault();
    v.write("n/c.md", "# C\n\nzebra gamma, see [[b]]\n");
    await index(v, { detectPlaceholders: flagging(v) });
    const cToB =
      "SELECT 1 FROM vault_edges WHERE source_path = 'n/c.md' AND target_path = 'n/b.md'";
    const bToA =
      "SELECT 1 FROM vault_edges WHERE source_path = 'n/b.md' AND target_path = 'n/a.md'";
    expect(rowsOf(v, cToB).length).toBe(1);

    v.write("n/c.md", "# C\n\nzebra gamma, link removed\n");
    await index(v, { detectPlaceholders: flagging(v, "n/b.md") });
    expect(rowsOf(v, cToB)).toEqual([]);
    expect(rowsOf(v, bToA).length).toBe(1);
  });

  it("a kept edge is dropped once the note at its other end is index-excluded", async () => {
    const v = makeVault();
    await index(v, { detectPlaceholders: flagging(v) });
    const touchingA =
      "SELECT source_path, target_path FROM vault_edges WHERE source_path = 'n/a.md' OR target_path = 'n/a.md'";
    expect(rowsOf(v, touchingA).length).toBeGreaterThan(0);

    await index(v, {
      detectPlaceholders: flagging(v, "n/b.md"),
      isIndexExcluded: (rel) => rel === "n/a.md",
    });
    expect(rowsOf(v, touchingA)).toEqual([]);
  });
});
