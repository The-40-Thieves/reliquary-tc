// find_link_cycles `include_context` reads each note of a returned loop a second time. That read can
// be refused, or find the note changed or gone, after the graph pass saw the link: the link is then
// returned without text and the call still succeeds (Refs #1332). A separate file: the readNote mock
// must not reach any other test's module graph.
import { err } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CycleResult, contextOf, scanCycles } from "./link-cycles-test-helpers";
import type { TestVault } from "./m1-helpers";

/** What the second read of b.md does; the first (the graph pass) always sees the file. */
let reread: ((abs: string) => string) | undefined;
const reads = new Map<string, number>();

vi.mock("../src/vault/notes-io", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/vault/notes-io")>();
  return {
    ...actual,
    readNote: (abs: string) => {
      const n = (reads.get(abs) ?? 0) + 1;
      reads.set(abs, n);
      if (reread && n > 1 && abs.endsWith("b.md")) return { raw: reread(abs), hash: "" };
      return actual.readNote(abs);
    },
  };
});

const FILES = {
  "a.md": "alpha see [[b]]\n",
  "b.md": "beta see [[c]]\n",
  "c.md": "gamma see [[a]]\n",
};

let v: TestVault;
afterEach(() => {
  v?.cleanup();
  reread = undefined;
  reads.clear();
});

async function scan(second: (abs: string) => string): Promise<CycleResult> {
  reread = second;
  const run = await scanCycles(FILES, { include_context: true });
  v = run.v;
  return run.d;
}

const enoent = (): never => {
  throw Object.assign(new Error("ENOENT: no such file, open 'b.md'"), { code: "ENOENT" });
};

describe("find_link_cycles: include_context when the second read differs", () => {
  it("a refused read gives the link no text, is counted, and is not an error", async () => {
    const d = await scan((abs) => {
      throw err.aclDenied("safe open refused the path: test", { path: abs });
    });
    expect(d.cycles).toEqual([["a.md", "b.md", "c.md", "a.md"]]);
    expect(contextOf(d, "b.md")).toEqual({ from: "b.md", to: "c.md" });
    expect(d.notes_read_refused).toBe(1);
    expect(contextOf(d, "a.md")).toMatchObject({ line: 1, text: "alpha see [[b]]" });
    expect(contextOf(d, "c.md")).toMatchObject({ line: 1, text: "gamma see [[a]]" });
    expect(JSON.stringify(d)).not.toContain("beta");
  });

  it.each([
    ["no longer holds the link", () => "beta rewritten, the link is gone\n"],
    ["now links somewhere else", () => "beta see [[a]]\n"],
    ["was deleted", enoent],
  ])("a note that %s marks its link missing", async (_name, second) => {
    const d = await scan(second);
    expect(contextOf(d, "b.md")).toEqual({ from: "b.md", to: "c.md", missing: true });
    expect(d).not.toHaveProperty("notes_read_refused");
    expect(contextOf(d, "a.md")).toMatchObject({ text: "alpha see [[b]]" });
  });

  it("reads each note of the page once more, however many loops it is in", async () => {
    reread = undefined;
    const run = await scanCycles(
      { ...FILES, "a.md": "alpha see [[b]] and [[c]]\n", "c.md": "gamma see [[a]] and [[b]]\n" },
      { include_context: true, min_length: 2 },
    );
    v = run.v;
    expect(run.d.cycles.length).toBeGreaterThan(1);
    expect([...reads.values()]).toEqual([2, 2, 2]);
  });
});
