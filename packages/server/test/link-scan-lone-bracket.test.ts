// GH #1657: a wikilink whose target or alias holds a single `]` was dropped by the link scanner
// (neither resolved nor reported unresolved), so its target read as an orphan. The scanner now
// ends such a link at the first `]]` when the brackets inside it pair up, as in every example of
// the report (`a [b] c`). These cases pin the new rule, the shapes it deliberately
// still refuses, and that links without a lone `]`, links in code and embeds are unchanged.
import { afterEach, describe, expect, it } from "vitest";
import { scanLinks, scanWikilinks } from "../src/vault/link-scan";
import { buildVaultIndex, extractLinks } from "../src/vault/links";
import { pruneHubLinks } from "../src/vault/prune";
import { rewriteLinks } from "../src/vault/rewrite";
import { makeTestVault, type TestVault } from "./m1-helpers";

const TABLE_ROW = "| [[Notes/target\\|are you a coder or a [vibe]coder?]] | x |";

const inners = (line: string): string[] => scanWikilinks(line).map((m) => m.inner);

describe("scanWikilinks: a lone ] inside [[...]] (GH #1657)", () => {
  it("the reporter's three lines each hold one link", () => {
    expect(inners("see [[Notes/target|plain alias]] here")).toEqual(["Notes/target|plain alias"]);
    expect(inners("see [[Notes/target|a [b] c]] here")).toEqual(["Notes/target|a [b] c"]);
    expect(inners(TABLE_ROW)).toEqual(["Notes/target\\|are you a coder or a [vibe]coder?"]);
  });

  it("reports the whole span, up to the first ]]", () => {
    const line = "x [[Note|a [b] c]]] y";
    const [m] = scanWikilinks(line);
    expect(m).toEqual({
      start: 2,
      end: 18,
      raw: "[[Note|a [b] c]]",
      bang: false,
      inner: "Note|a [b] c",
    });
    expect(scanWikilinks(line)).toHaveLength(1);
  });

  it("a bracket pair in the target, nested pairs, and in an embed", () => {
    expect(inners("[[Note [1] two|alias]]")).toEqual(["Note [1] two|alias"]);
    expect(inners("[[N|a [b [c] d] e [f] g]]")).toEqual(["N|a [b [c] d] e [f] g"]);
    const [embed] = scanWikilinks("![[img [1].png|200]]");
    expect(embed).toMatchObject({ bang: true, inner: "img [1].png|200", start: 0, end: 20 });
  });

  it("several links on one line, with and without a lone ]", () => {
    expect(inners("[[A]] [[B|x [y] z]] [[C|[z]]] [[D]]")).toEqual(["A", "B|x [y] z", "C|[z", "D"]);
  });

  it("[[A|x [y]] z]] ends at its first ]], as it always did", () => {
    // The first `]` is already followed by `]`, so this is the old match, not the lone-`]` rule.
    expect(scanWikilinks("[[A|x [y]] z]]")).toMatchObject([{ raw: "[[A|x [y]]", inner: "A|x [y" }]);
  });

  it("scanLinks agrees with scanWikilinks", () => {
    const line = "see [[Notes/target|a [b] c]] and [t](u.md)";
    expect(scanLinks(line).map((m) => [m.kind, m.raw])).toEqual([
      ["wikilink", "[[Notes/target|a [b] c]]"],
      ["mdlink", "[t](u.md)"],
    ]);
  });
});

describe("scanWikilinks: shapes a lone ] does not turn into a link", () => {
  it.each([
    ["no closing ]]", "[[a] b and more"],
    ["inner would start with ]", "[[]x]]"],
    ["empty", "[[]]"],
    ["spans a newline", "[[a [b] c\nd]]"],
    ["code-like prose: the ] closes nothing", "arr[[0] + x[1]] more"],
    ["a ] that closes nothing", "[[a ] b]]"],
    ["a second ] that closes nothing", "[[a [b] c] d]]"],
    ["a [ left open", "[[a [b] [ c]]"],
    ["an embed whose ] closes nothing", "![[img ] x.png|200]]"],
  ])("%s: no link", (_name, line) => {
    expect(scanWikilinks(line)).toEqual([]);
    expect(scanLinks(line).filter((m) => m.kind === "wikilink")).toEqual([]);
  });

  it("prune leaves code-like prose alone", () => {
    const text = "- see arr[[0] + x[1]] here";
    const policy = { removeUnresolved: true, removeDuplicates: true };
    expect(pruneHubLinks(text, buildVaultIndex(["a.md"]), policy)).toEqual({ text, removed: [] });
    expect(extractLinks(text)).toEqual([]);
  });

  it("does not swallow a later link: another [[ before the ]] ends the attempt", () => {
    expect(inners("[[un [c] and [[Note]]")).toEqual(["Note"]);
    expect(inners("[[a [b] c](x.md) and [[d]]")).toEqual(["d"]);
  });

  it("does not claim a markdown link: a ]( before the ]] ends the attempt", () => {
    const line = "[[a](b.md) c]]";
    expect(scanWikilinks(line)).toEqual([]);
    expect(scanLinks(line).map((m) => [m.kind, m.raw])).toEqual([["mdlink", "[[a](b.md)"]]);
    expect(inners("[[A|see [x](y.md) ok]]")).toEqual([]);
  });
});

describe("links without a lone ] are unchanged", () => {
  it.each([
    ["[[Note]]", ["Note"]],
    ["[[Note#Heading|Alias]]", ["Note#Heading|Alias"]],
    ["| [[Note\\|Alias]] | b |", ["Note\\|Alias"]],
    ["[[a]][[b]]", ["a", "b"]],
    ["[[a]]] tail", ["a"]],
    ["[[unclosed and [[Note]]", ["unclosed and [[Note"]],
    ["[[[Note]]](x.md)", ["[Note"]],
    ["- [ ] task [[Note]]", ["Note"]],
    ["a [ b ] c", []],
  ])("%j", (line, expected) => {
    expect(inners(line)).toEqual(expected);
  });

  it("an embed keeps its kind, target and size", () => {
    expect(extractLinks("![[Image.png|200]] and ![alt](img.png)")).toMatchObject([
      { kind: "embed", target: "Image.png", display: "200", col: 1 },
      { kind: "embed", target: "img.png", display: "alt" },
    ]);
  });
});

describe("extractLinks with a lone ] (GH #1657)", () => {
  it("splits target and alias as for any other link", () => {
    expect(extractLinks(`see [[Notes/target|a [b] c]] here\n${TABLE_ROW}`)).toMatchObject([
      { kind: "wikilink", target: "Notes/target", display: "a [b] c", line: 1, col: 5 },
      {
        kind: "wikilink",
        target: "Notes/target",
        display: "are you a coder or a [vibe]coder?",
        line: 2,
        col: 3,
      },
    ]);
  });

  it("an embed with a lone ] is an embed", () => {
    expect(extractLinks("![[shot [1].png|300]]")).toMatchObject([
      { kind: "embed", target: "shot [1].png", display: "300", inCodeblock: false },
    ]);
  });

  it("links in a fenced block or inline code stay flagged inCodeblock", () => {
    const doc = "```\n[[A|x [y] z]]\n[[B]]\n```\n`[[C|x [y] z]]` `[[D]]` [[E|x [y] z]]";
    expect(extractLinks(doc).map((l) => [l.target, l.inCodeblock])).toEqual([
      ["A", true],
      ["B", true],
      ["C", true],
      ["D", true],
      ["E", false],
    ]);
  });

  it("a link never spans two lines", () => {
    expect(extractLinks("[[a [b] c\nd]]")).toEqual([]);
  });
});

describe("consumers see the link", () => {
  it("rewriteLinks retargets it and keeps the alias and the table pipe", () => {
    const map = (t: string) => (t === "Notes/target" ? "Moved/target" : null);
    expect(rewriteLinks(TABLE_ROW, map)).toMatchObject({
      text: "| [[Moved/target\\|are you a coder or a [vibe]coder?]] | x |",
      count: 1,
    });
    expect(rewriteLinks("[[Notes/target|a [b] c]] [[Other]]", map).text).toBe(
      "[[Moved/target|a [b] c]] [[Other]]",
    );
  });

  it("rewriteLinks leaves a fenced link alone", () => {
    const doc = "```\n[[Notes/target|a [b] c]]\n```";
    expect(rewriteLinks(doc, () => "X")).toMatchObject({ text: doc, count: 0 });
  });

  it("rewriteLinks still refuses to write a NEW target that holds ]", () => {
    expect(() => rewriteLinks("[[Old]]", () => "a]b/Note")).toThrow(/cannot be written/);
    expect(() => rewriteLinks("[[Old|x [y] z]]", () => "a]b")).toThrow(/cannot be written/);
  });

  it("pruneHubLinks keeps a resolved one and removes an unresolved one to its alias", () => {
    const index = buildVaultIndex(["Notes/target.md"]);
    const policy = { removeUnresolved: true, removeDuplicates: false };
    const kept = "- [[Notes/target|a [b] c]]";
    expect(pruneHubLinks(kept, index, policy)).toEqual({ text: kept, removed: [] });
    expect(pruneHubLinks("- [[Gone|a [b] c]] tail", index, policy)).toMatchObject({
      text: "- a [b] c tail",
      removed: [{ target: "Gone", reason: "unresolved" }],
    });
  });
});

describe("link tools count the edge (GH #1657)", () => {
  let v: TestVault | undefined;
  afterEach(() => v?.cleanup());

  const data = async (tool: string, input: Record<string, unknown>): Promise<string> => {
    const r = await (v as TestVault).call(tool, { vault: "test", ...input });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    return JSON.stringify(r.ok ? r.data : null);
  };

  it("the target has a backlink, is no orphan, and nothing is unresolved", async () => {
    v = makeTestVault({
      files: {
        "Hub.md": `# Hub\n\n| note | x |\n| --- | --- |\n${TABLE_ROW}\n\n[[Hub]]\n`,
        "Notes/target.md": "body, back to [[Hub]]\n",
      },
    });
    expect(await data("get_backlinks", { path: "Notes/target.md" })).toContain("Hub.md");
    expect(await data("find_orphans", {})).not.toContain("Notes/target.md");
    expect(await data("find_unresolved_links", {})).not.toContain("Notes/target");
  });
});
