import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { chunkContextFields, enrichChunkText } from "../src/search/chunk";
import { frontmatterLines } from "../src/search/frontmatter-context";
import { stallTimeout } from "./stall-timeouts";

describe("frontmatter context rendering", () => {
  it("keeps later fields when an earlier value cannot fit the remaining header budget", () => {
    expect(enrichChunkText("A.md", [], "body", `a: first\nb: ${"x".repeat(100)}\nc: ok`, 30)).toBe(
      "a: first\nc: ok\nA\n\nbody",
    );
  });

  it("processes long unmatched wikilinks promptly on the first call", () => {
    const moduleUrl = new URL("../src/search/frontmatter-context.ts", import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { frontmatterLines } = await import(${JSON.stringify(moduleUrl)});
const start = performance.now();
const lines = frontmatterLines({ summary: "[".repeat(100_000) }, ["summary"]);
console.log(JSON.stringify({ lines, elapsed: performance.now() - start }));`,
      ],
      { encoding: "utf8", timeout: stallTimeout(2_000) },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout) as { lines: string[]; elapsed: number };
    expect(output.lines).toEqual([]);
    expect(output.elapsed).toBeLessThan(250);
  });

  it("retains malformed links and bracket-containing targets while reducing valid links", () => {
    expect(
      frontmatterLines(
        { summary: "[[broken] text [[folder/[Target.md]] [[a|alias|extra]] [[]] [[last" },
        ["summary"],
      ),
    ).toEqual(["summary: [[broken] text [Target alias|extra [[]] [[last"]);
  });
  it("falls back to the link target when the alias is empty", () => {
    expect(frontmatterLines({ owner: "[[people/Alice|]]" }, ["owner"])).toEqual(["owner: Alice"]);
  });

  it("reports no searchable fields while chunk context is disabled", () => {
    expect(chunkContextFields({ enabled: false, frontmatterFields: ["summary"] })).toEqual([]);
    expect(chunkContextFields({ enabled: true, frontmatterFields: ["summary"] })).toEqual([
      "summary",
    ]);
  });
});
