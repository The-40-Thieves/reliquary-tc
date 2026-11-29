import { describe, expect, it } from "vitest";
import type { Database } from "../src/db/types";
import { bm25Chunks, ensureChunkFts } from "../src/search/chunk_fts";
import { indexNote } from "../src/search/indexer";
import { makeM2Vault } from "./m2-helpers";

/** Drops every lexical row, then rebuilds through a fresh handle so the per-connection cache misses. */
function rebuildLexical(db: Database): Database {
  db.exec("DELETE FROM chunk_fts");
  const reopened = {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => db.prepare(sql),
  } as Database;
  expect(ensureChunkFts(reopened, { enrich: true })).toBe(true);
  return reopened;
}

describe("searchable frontmatter production indexing", () => {
  it("rebuilds mixed raw and enriched rows without adding context to raw text", async () => {
    const v = makeM2Vault();
    try {
      await indexNote(v.db, v.provider, v.id, "heliotrope.md", "raw body", false, () => 1);
      await indexNote(
        v.db,
        v.provider,
        v.id,
        "amaranth.md",
        "enriched body",
        false,
        () => 1,
        undefined,
        true,
      );
      const reopened = rebuildLexical(v.db);
      expect(bm25Chunks(reopened, v.id, "heliotrope", 5)).toHaveLength(0);
      expect(bm25Chunks(reopened, v.id, "amaranth", 5)).toHaveLength(1);
    } finally {
      v.cleanup();
    }
  });

  it("rebuilds lost lexical rows with the exact stored frontmatter header", async () => {
    const v = makeM2Vault({
      chunkContext: { enabled: true, frontmatterFields: ["summary"] },
      files: { "A.md": "---\nsummary: heliotrope\n---\nbody" },
    });
    try {
      expect((await v.call("index_vault", { vault: v.id })).ok).toBe(true);
      expect(bm25Chunks(v.db, v.id, "heliotrope", 5)).toHaveLength(1);
      const reopened = rebuildLexical(v.db);
      expect(bm25Chunks(reopened, v.id, "heliotrope", 5)[0]?.content).toBe("body");
    } finally {
      v.cleanup();
    }
  });

  it("uses folder overrides on index-on-write as well as vault reconciliation", async () => {
    const seen: string[] = [];
    const v = makeM2Vault({
      files: {
        "folder/SCHEMA.md": "---\nconventions:\n  searchable: [description]\n---\nrules",
      },
    });
    const embed = v.provider.embed;
    v.provider.embed = async (texts, opts) => {
      seen.push(...texts);
      return embed(texts, opts);
    };
    try {
      await indexNote(
        v.db,
        v.provider,
        v.id,
        "folder/A.md",
        "---\nsummary: ignored\ndescription: amaranth\n---\nbody",
        false,
        () => 1,
        undefined,
        { enabled: true, frontmatterFields: ["summary"] },
        undefined,
        undefined,
        undefined,
        {
          conventions: { vaultId: v.id, root: v.root, acl: v.acl, grantedScopes: ["read:notes"] },
        },
      );
      expect(seen).toEqual(["description: amaranth\nA\n\nbody"]);
    } finally {
      v.cleanup();
    }
  });

  it("uses global fields and nearest folder overrides through index_vault", async () => {
    const seen: string[] = [];
    const context = { enabled: true, frontmatterFields: ["summary"] };
    const v = makeM2Vault({
      chunkContext: context,
      files: {
        "A.md": "---\nsummary: heliotrope\n---\nroot body",
        "folder/SCHEMA.md": "---\nconventions:\n  searchable: [description]\n---\nrules",
        "folder/B.md": "---\nsummary: ignoredsummary\ndescription: amaranth\n---\nfolder body",
        "folder/empty/SCHEMA.md": "---\nconventions:\n  searchable: []\n---\nrules",
        "folder/empty/C.md":
          "---\nsummary: ignoredsummary\ndescription: ignoredescription\n---\nempty body",
      },
    });
    const embed = v.provider.embed;
    v.provider.embed = async (texts, opts) => {
      seen.push(...texts);
      return embed(texts, opts);
    };
    try {
      const result = await v.call("index_vault", { vault: v.id });
      expect(result.ok).toBe(true);
      expect(seen).toContain("summary: heliotrope\nA\n\nroot body");
      expect(seen).toContain("description: amaranth\nB\n\nfolder body");
      expect(seen).toContain("C\n\nempty body");
      expect(bm25Chunks(v.db, v.id, "heliotrope", 5).map((h) => h.path)).toEqual(["A.md"]);
      expect(bm25Chunks(v.db, v.id, "amaranth", 5).map((h) => h.path)).toEqual(["folder/B.md"]);
      expect(bm25Chunks(v.db, v.id, "ignoredsummary", 5)).toHaveLength(0);
    } finally {
      v.cleanup();
    }
  });
});
