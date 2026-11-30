// THE-406 — contextual chunk enrichment. Pins: (1) with enrich on, the provider embeds
// "{title} — {breadcrumb}\n\n{content}" while chunks.content stays the raw section text;
// (2) default off embeds the raw text (byte-identical to pre-THE-406); (3) flipping the flag
// re-embeds an unchanged note (the content hash covers the enriched text); (4) BM25 matches on
// the enriched text but bm25Chunks returns the RAW content (chunks JOIN).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runMigrations } from "../src/db/migrate";
import type { Database } from "../src/db/types";
import type { EmbeddingProvider } from "../src/embeddings";
import { bm25Chunks, ensureChunkFts } from "../src/search/chunk_fts";
import { enrichChunkText, indexNote } from "../src/search/indexer";
import { computeNotePlan, estimateEmbedTokens } from "../src/search/indexing/note-plan";
import { contentHash } from "../src/vault/paths";
import { openMemoryDb } from "./helpers";
import { FAKE_AWS_ACCESS_KEY_ID } from "./helpers/fake-secrets";

const INIT_SQL = readFileSync(
  fileURLToPath(new URL("../src/migrations/20260519_001_initial.sql", import.meta.url)),
  "utf8",
);

function baseDb(): Database {
  const db = openMemoryDb();
  runMigrations(db, [{ version: "20260519_001", sql: INIT_SQL }]);
  runMigrations(db, [
    {
      version: "20260719_001",
      sql: readFileSync(
        fileURLToPath(
          new URL("../src/migrations/20260719_001_chunks_body_sha.sql", import.meta.url),
        ),
        "utf8",
      ),
    },
  ]);
  return db;
}

function capturingProvider(seen: string[]): EmbeddingProvider {
  return {
    id: "fake:embed",
    provider: "fake",
    model: "embed",
    dimensions: 3,
    embed: async (texts) => {
      seen.push(...texts);
      return texts.map(() => [0.1, 0.2, 0.3]);
    },
  };
}

const RAW = "# Setup\n\nrun the reconcile nightly";
const PATH = "ops/Vault Health.md";

describe("THE-406 contextual chunk enrichment", () => {
  it("indexes configured YAML summary in both vector text and lexical search", async () => {
    const db = baseDb();
    const seen: string[] = [];
    try {
      await indexNote(
        db,
        capturingProvider(seen),
        "v1",
        PATH,
        `---\nsummary: heliotrope orchestration\n---\n${RAW}`,
        false,
        () => 1,
        undefined,
        { enabled: true, frontmatterFields: ["summary"] },
      );
      expect(seen).toEqual([
        "summary: heliotrope orchestration\nVault Health — Setup\n\nrun the reconcile nightly",
      ]);
      expect(bm25Chunks(db, "v1", "heliotrope", 5)[0]?.content).toBe("run the reconcile nightly");
    } finally {
      db.close?.();
    }
  });

  it("enrichChunkText prefixes title + breadcrumb; title only for preamble", () => {
    expect(enrichChunkText(PATH, ["Setup"], "body")).toBe("Vault Health — Setup\n\nbody");
    expect(enrichChunkText("A.md", [], "body")).toBe("A\n\nbody");
  });

  it("renders selected scalar and list values in order, reducing wikilinks", async () => {
    const db = baseDb();
    const seen: string[] = [];
    try {
      await indexNote(
        db,
        capturingProvider(seen),
        "v1",
        "A.md",
        '---\nsummary: "[[deep/Target|Friendly]] [[deep/Other]]"\ntags: [one, two]\ncount: 3\nready: false\nnested: {x: y}\nempty: null\n---\nbody',
        false,
        () => 1,
        undefined,
        {
          enabled: true,
          frontmatterFields: ["ready", "summary", "tags", "count", "nested", "empty"],
        },
      );
      expect(seen).toEqual([
        "ready: false\nsummary: Friendly Other\ntags: one, two\ncount: 3\nA\n\nbody",
      ]);
    } finally {
      db.close?.();
    }
  });

  it("embeds the enriched text but stores the raw content", async () => {
    const db = baseDb();
    const seen: string[] = [];
    const provider = capturingProvider(seen);
    await indexNote(db, provider, "v1", PATH, RAW, false, () => 1, undefined, true);
    expect(seen).toEqual(["Vault Health — Setup\n\nrun the reconcile nightly"]);
    const row = db.prepare("SELECT content FROM chunks").get() as { content: string };
    expect(row.content).toBe("run the reconcile nightly");
  });

  it("caps each field at 300 and the complete header at 600 on word boundaries", async () => {
    const db = baseDb();
    const seen: string[] = [];
    try {
      const value = "orchid ".repeat(100);
      await indexNote(
        db,
        capturingProvider(seen),
        "v1",
        "A.md",
        `---\na: ${value}\nb: ${value}\nc: ${value}\n---\nbody`,
        false,
        () => 1,
        undefined,
        { enabled: true, frontmatterFields: ["a", "b", "c"] },
      );
      const header = seen[0]?.split("\n\n")[0] ?? "";
      expect(header.length).toBeGreaterThan(300);
      expect(header.length).toBeLessThanOrEqual(600);
      for (const line of header.split("\n").slice(0, -1)) {
        expect(line.length).toBeLessThanOrEqual(300);
        expect(line).toMatch(/orchid$/);
      }
    } finally {
      db.close?.();
    }
  });

  it("default off embeds the raw text unchanged", async () => {
    const db = baseDb();
    const seen: string[] = [];
    await indexNote(db, capturingProvider(seen), "v1", PATH, RAW, false, () => 1);
    expect(seen).toEqual(["run the reconcile nightly"]);
  });

  it("budgets the header with every body at a small provider input limit", async () => {
    const db = baseDb();
    const seen: string[] = [];
    const provider = capturingProvider(seen);
    const capture = provider.embed;
    provider.embed = async (texts, opts) => {
      for (const text of texts) {
        if (estimateEmbedTokens(text) > 64) throw new Error("input exceeds 64 tokens");
      }
      return capture(texts, opts);
    };
    try {
      await indexNote(
        db,
        provider,
        "v1",
        "A.md",
        `---\nsummary: ${"orchid ".repeat(90)}\n---\n${"body ".repeat(80)}`,
        false,
        () => 1,
        undefined,
        { enabled: true, frontmatterFields: ["summary"] },
        undefined,
        undefined,
        undefined,
        { chunkTokens: 64 },
      );
      expect(seen.length).toBeGreaterThan(1);
      for (const text of seen) expect(estimateEmbedTokens(text)).toBeLessThanOrEqual(64);
      const content = db.prepare("SELECT content FROM chunks ORDER BY chunk_index").all() as {
        content: string;
      }[];
      expect(
        content
          .map((c) => c.content)
          .join("")
          .replace(/\s/g, ""),
      ).toBe("body".repeat(80));
    } finally {
      db.close?.();
    }
  });

  it("flipping the flag re-embeds an unchanged note (hash covers the enriched text)", async () => {
    const db = baseDb();
    const seen: string[] = [];
    const provider = capturingProvider(seen);
    await indexNote(db, provider, "v1", "a.md", RAW, false, () => 1);
    expect(seen).toHaveLength(1);
    // Same note, enrichment on: the content hash differs -> re-embed, not skip.
    const r = await indexNote(db, provider, "v1", "a.md", RAW, false, () => 2, undefined, true);
    expect(r.upserted).toBe(1);
    expect(seen).toHaveLength(2);
    // Idempotent under the same flag: a third pass skips.
    const r2 = await indexNote(db, provider, "v1", "a.md", RAW, false, () => 3, undefined, true);
    expect(r2.unchanged).toBe(1);
    expect(seen).toHaveLength(2);
  });

  it("secret-gates the original body before header budgeting can split a credential", async () => {
    const db = baseDb();
    const seen: string[] = [];
    try {
      const result = await indexNote(
        db,
        capturingProvider(seen),
        "v1",
        "A.md",
        `---\nsummary: ${"orchid ".repeat(90)}\n---\n${"safe ".repeat(17)}${FAKE_AWS_ACCESS_KEY_ID}\n\n# Clean\n\nharmless`,
        false,
        () => 1,
        undefined,
        { enabled: true, frontmatterFields: ["summary"] },
        undefined,
        undefined,
        undefined,
        { chunkTokens: 64 },
      );
      expect(result.secretsSkipped).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("Clean\n\nharmless");
      expect(db.prepare("SELECT content FROM chunks").all()).toEqual([{ content: "harmless" }]);
    } finally {
      db.close?.();
    }
  });

  it("persists raw-body edits without re-embedding byte-identical enriched text", async () => {
    const db = baseDb();
    const seen: string[] = [];
    const provider = capturingProvider(seen);
    try {
      await indexNote(db, provider, "v1", "A.md", "summary: X\nA\n\nbody", false, () => 1);
      const hash = (db.prepare("SELECT content_hash FROM chunks").get() as { content_hash: string })
        .content_hash;
      await indexNote(
        db,
        provider,
        "v1",
        "A.md",
        "---\nsummary: X\n---\nbody",
        false,
        () => 2,
        undefined,
        { enabled: true, frontmatterFields: ["summary"] },
      );
      expect(seen).toEqual(["summary: X\nA\n\nbody"]);
      expect(db.prepare("SELECT content, body_sha, content_hash FROM chunks").get()).toEqual({
        content: "body",
        body_sha: contentHash("body"),
        content_hash: hash,
      });
      expect(bm25Chunks(db, "v1", "body", 5)[0]?.content).toBe("body");
    } finally {
      db.close?.();
    }
  });

  it("does not dedup identical enriched text produced from different raw bodies", () => {
    const db = baseDb();
    const registry = new Map<string, string>();
    try {
      const first = computeNotePlan(
        db,
        "v1",
        "old/A.md",
        "summary: X\nA\n\nbody",
        1,
        false,
        registry,
        true,
      );
      const second = computeNotePlan(
        db,
        "v1",
        "new/A.md",
        "---\nsummary: X\n---\nbody",
        1,
        { enabled: true, frontmatterFields: ["summary"] },
        registry,
        true,
      );
      expect(first.plan?.toEmbed[0]?.contentHash).toBe(second.plan?.toEmbed[0]?.contentHash);
      expect(first.plan?.toEmbed[0]?.bodySha).not.toBe(second.plan?.toEmbed[0]?.bodySha);
      expect(second.dedupSkipped).toBe(0);
      expect(second.plan?.toEmbed[0]?.skipEmbed).not.toBe(true);
    } finally {
      db.close?.();
    }
  });

  it("divergence-rebuild reconstructs ENRICHED fts text when the flag is threaded (THE-408)", () => {
    const db = baseDb();
    // Simulate an enriched index whose chunk_fts rows were lost: chunks hold raw content +
    // headings metadata; the first ensure sees the count divergence and rebuilds.
    db.prepare(
      "INSERT INTO chunks (id, vault_id, path, chunk_index, headings, content, content_hash, token_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "c1",
      "v1",
      PATH,
      "1",
      JSON.stringify(["Setup"]),
      "run the reconcile nightly",
      "h",
      1,
      0,
      0,
    );
    if (!ensureChunkFts(db, { enrich: true })) return; // FTS5 not compiled into this runtime

    // THE-711 follow-up: chunk_fts is contentless, so the indexed text cannot be read back. That
    // is not a weaker assertion — it is a better one. Enrichment exists so the title and heading
    // crumb become SEARCHABLE, so the property is tested by searching for them: "Vault Health" and
    // "Setup" appear only in the enriched prefix, never in the raw body. A rebuild that
    // de-enriched (the exact failure THE-408 guards, and the one external-content FTS5 would have
    // caused silently) matches neither.
    expect(bm25Chunks(db, "v1", "vault health", 5).map((h) => h.chunk_id)).toEqual(["c1"]);
    expect(bm25Chunks(db, "v1", "Setup", 5).map((h) => h.chunk_id)).toEqual(["c1"]);
    // ...and the RAW body is still what comes back, never the enriched copy.
    expect(bm25Chunks(db, "v1", "reconcile", 5)[0]?.content).toBe("run the reconcile nightly");
  });

  it("BM25 matches on the title but returns the raw content", async () => {
    const db = baseDb();
    if (!ensureChunkFts(db)) return; // FTS5 not compiled into this runtime — no-op path is pinned elsewhere
    const seen: string[] = [];
    await indexNote(db, capturingProvider(seen), "v1", PATH, RAW, false, () => 1, undefined, true);
    const hits = bm25Chunks(db, "v1", "vault health", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.content).toBe("run the reconcile nightly");
  });
});
