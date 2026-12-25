/** Browser-only lexical index. Does not load the vault or any embedding model. */
import { type Chunk, enrichChunkText, splitNote } from "../search/chunk-core";
import { jsTokenize } from "../util/tokenize";

export { enrichChunkText, jsTokenize };
export async function browserChunks(body: string): Promise<Chunk[]> {
  const encoder = new TextEncoder();
  return Promise.all(
    splitNote(body).map(async (chunk) => {
      const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(chunk.content));
      const contentHash = Array.from(new Uint8Array(bytes), (v) =>
        v.toString(16).padStart(2, "0"),
      ).join("");
      return { ...chunk, contentHash };
    }),
  );
}

export interface NoteInput {
  path: string;
  body: string;
}

export async function buildIndex(notes: readonly NoteInput[]) {
  const rows: { path: string; chunk: Chunk; length: number }[] = [];
  const index = new Map<string, Map<number, number>>();
  let total = 0;
  for (const note of notes) {
    for (const chunk of await browserChunks(note.body)) {
      const tokens = jsTokenize(enrichChunkText(note.path, chunk.headings, chunk.content));
      const id = rows.length;
      rows.push({ path: note.path, chunk, length: tokens.length });
      total += tokens.length;
      for (const token of tokens) {
        let posting = index.get(token);
        if (!posting) {
          posting = new Map();
          index.set(token, posting);
        }
        posting.set(id, (posting.get(id) ?? 0) + 1);
      }
    }
  }
  function rowAt(id: number) {
    const row = rows[id];
    if (!row) throw new Error("Unknown posting in the browser index");
    return row;
  }
  // BM25 with FTS5 defaults. Scores are positive here, higher ranks first.
  return (query: string, limit = 10) => {
    const scores = new Map<number, number>();
    for (const term of new Set(jsTokenize(query))) {
      const posting = index.get(term);
      if (!posting) continue;
      const idf = Math.max(
        1e-6,
        Math.log((rows.length - posting.size + 0.5) / (posting.size + 0.5)),
      );
      for (const [id, tf] of posting) {
        const length = (rowAt(id).length * rows.length) / total;
        scores.set(
          id,
          (scores.get(id) ?? 0) + (idf * tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * length)),
        );
      }
    }
    return [...scores]
      .sort(([a, x], [b, y]) => y - x || a - b)
      .slice(0, Math.max(0, limit))
      .map(([id, score]) => ({ ...rowAt(id), score }));
  };
}
