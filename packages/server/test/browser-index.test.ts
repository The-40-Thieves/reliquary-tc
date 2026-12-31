import { expect, test } from "vitest";
import { browserChunks, buildIndex } from "../src/browser/index";
import { chunkNote } from "../src/search/chunk";

test("browser Markdown boundaries, breadcrumbs and hashes agree with the server", async () => {
  const doc = "# Café\nαβγ\n## Test\n```\n# fenced\n```\n\n" + "repeat ".repeat(1000);
  expect(await browserChunks(doc)).toEqual(chunkNote(doc));
});
test("ranked lexical hits use titles, repeated terms and Unicode", async () => {
  const search = await buildIndex([
    { path: "Café.md", body: "# Brew\ngrind grind grind" },
    { path: "tea.md", body: "steep tea and grind once" },
  ]);
  expect(search("GRIND")[0]?.path).toBe("Café.md");
  expect(search("café")[0]?.path).toBe("Café.md");
  expect(search("brew")[0]?.path).toBe("Café.md");
  expect(search("missing")).toEqual([]);
});

test("every note in the sample-sized corpus is reachable by its unique term", async () => {
  const notes = Array.from({ length: 200 }, (_, i) => ({
    path: `vault/entry-${i}.md`,
    body: `## Decision\ncommon signal${i}`,
  }));
  const search = await buildIndex(notes);
  for (const note of notes) {
    const hits = search(note.body.split(" ").at(-1) ?? "");
    expect(hits.map((hit) => hit.path)).toEqual([note.path]);
  }
  expect(search("common", 2).map((hit) => hit.path)).toEqual(
    notes.slice(0, 2).map((note) => note.path),
  );
  expect(search("common", 0)).toEqual([]);
});
