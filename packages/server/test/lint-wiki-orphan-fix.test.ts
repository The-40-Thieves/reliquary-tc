// lint_wiki's orphan proposal (Refs #1333): it names the folder's hand-written index note with a
// ready patch_note call, never the generated wiki index, and falls back to suggest_links.
import { afterEach, describe, expect, it } from "vitest";
import { hashTree, makeWikiHarness, type WikiHarness } from "./wiki-test-helpers";

type Proposal = {
  subject: string;
  tool: string;
  tool_args: Record<string, unknown>;
  suggested_action: string;
};

let h: WikiHarness;
afterEach(() => h?.v.cleanup());

async function orphanProposals(
  opts: Parameters<typeof makeWikiHarness>[0],
  input: Record<string, unknown> = {},
): Promise<Map<string, Proposal>> {
  h = makeWikiHarness(opts);
  const d = await h.data("lint_wiki", { checks: ["orphans"], ...input });
  const found = (d.proposals as Array<Proposal & { kind: string }>).filter(
    (p) => p.kind === "orphan",
  );
  return new Map(found.map((p) => [p.subject, p]));
}

const HUB = "# Daily\n\nNotes of each day.\n\n## Older\n\nArchive.\n";

describe("lint_wiki orphan proposal: the folder's index note", () => {
  it("names a note called like its folder and gives a patch_note call that links the orphan", async () => {
    const p = await orphanProposals({
      files: { "root.md": "[[daily/daily]]", "daily/daily.md": HUB, "daily/2026-01-01.md": "d1" },
    });
    expect(p.get("daily/2026-01-01.md")).toMatchObject({
      tool: "patch_note",
      tool_args: {
        vault: "test",
        path: "daily/daily.md",
        operation: "append",
        anchor: { type: "heading", heading: "Daily" },
        content: "- [[daily/2026-01-01]]",
      },
    });
    expect(p.get("daily/2026-01-01.md")?.suggested_action).toContain("daily/daily.md");
  });

  it("the proposed call, run as given, rescues the orphan; lint itself wrote nothing", async () => {
    const files = { "root.md": "[[daily/daily]]", "daily/daily.md": HUB, "daily/a.md": "a" };
    const p = await orphanProposals({ files });
    const before = hashTree(h.v.root);
    await h.data("lint_wiki", { checks: ["orphans"] });
    expect(hashTree(h.v.root)).toEqual(before);
    const fix = p.get("daily/a.md") as Proposal;
    const applied = await h.v.call(fix.tool, fix.tool_args);
    expect(applied.ok).toBe(true);
    expect(h.v.read("daily/daily.md")).toContain("[[daily/a]]");
    const after = await h.data("lint_wiki", { checks: ["orphans"] });
    expect(after.proposals.map((x: Proposal) => x.subject)).not.toContain("daily/a.md");
  });

  it("accepts index.md and README.md outside the wiki folder, whatever their case", async () => {
    const p = await orphanProposals({
      files: {
        "root.md": "[[one/Index]] [[two/readme]]",
        "one/Index.md": "no heading here\n",
        "one/a.md": "a",
        "two/readme.md": "# Two\n",
        "two/b.md": "b",
      },
    });
    expect(p.get("one/a.md")).toMatchObject({
      tool: "patch_note",
      tool_args: { path: "one/Index.md", anchor: { type: "frontmatter" } },
    });
    expect(p.get("two/b.md")).toMatchObject({
      tool: "patch_note",
      tool_args: { path: "two/readme.md", anchor: { type: "heading", heading: "Two" } },
    });
  });

  it("uses the nearest ancestor folder that has one, and never the vault root", async () => {
    const p = await orphanProposals({
      files: {
        "README.md": "# Vault\n[[top/top]]",
        "top/top.md": "# Top\n",
        "top/2026/deep.md": "deep",
        "loose.md": "loose",
      },
    });
    expect(p.get("top/2026/deep.md")?.tool_args).toMatchObject({ path: "top/top.md" });
    expect(p.get("loose.md")).toMatchObject({ tool: "suggest_links" });
  });

  it("picks one of several same-named headings by occurrence", async () => {
    const p = await orphanProposals({
      files: { "root.md": "[[n/n]]", "n/n.md": "## Notes\n\nx\n\n## Notes\n\ny\n", "n/a.md": "a" },
    });
    expect(p.get("n/a.md")?.tool_args).toMatchObject({
      anchor: { type: "heading", heading: "Notes", occurrence: 1 },
    });
    const fix = p.get("n/a.md") as Proposal;
    expect((await h.v.call(fix.tool, fix.tool_args)).ok).toBe(true);
  });
});

describe("lint_wiki orphan proposal: the fallback", () => {
  it("keeps suggest_links when the folder has no index note", async () => {
    const p = await orphanProposals({ files: { "daily/a.md": "a", "daily/b.md": "b" } });
    expect(p.get("daily/a.md")).toMatchObject({
      tool: "suggest_links",
      tool_args: { vault: "test", path: "daily/a.md" },
    });
  });

  it("never proposes the generated wiki index.md as a patch target", async () => {
    const p = await orphanProposals({
      files: { "wiki/index.md": "# Index\n", "wiki/Lonely.md": "lonely" },
      wikiFolder: "wiki",
    });
    expect(p.get("wiki/Lonely.md")).toMatchObject({ tool: "suggest_links" });
  });

  it("never proposes an index note the caller cannot read", async () => {
    const p = await orphanProposals({
      files: { "team/team.md": "# Team\n", "team/pub/a.md": "a" },
      acl: { readPaths: ["team/pub/**"] },
    });
    expect(p.get("team/pub/a.md")).toMatchObject({ tool: "suggest_links" });
    expect(JSON.stringify([...p.values()])).not.toContain("team/team.md");
  });

  it("an index note that is itself the orphan is not its own fix", async () => {
    const p = await orphanProposals({ files: { "solo/solo.md": "# Solo\n" } });
    expect(p.get("solo/solo.md")).toMatchObject({ tool: "suggest_links" });
  });
});

describe("lint_wiki orphans options", () => {
  const files = {
    "keep/a.md": "a",
    "templates/t.md": "t",
    "moc/list.md": "[[keep/a]]",
  };

  it("exclude exempts candidates", async () => {
    const p = await orphanProposals({ files }, { orphans: { exclude: ["templates/**"] } });
    expect([...p.keys()].sort()).toEqual(["moc/list.md"]);
  });

  it("ignore_link_sources stops chosen notes from rescuing orphans", async () => {
    const p = await orphanProposals({ files }, { orphans: { ignore_link_sources: ["moc/**"] } });
    expect([...p.keys()].sort()).toEqual(["keep/a.md", "moc/list.md", "templates/t.md"]);
  });

  it("never proposes an index note whose links the scan ignores", async () => {
    const p = await orphanProposals(
      {
        files: {
          "top/top.md": "# Top\n",
          "top/daily/daily.md": "# Daily\n",
          "top/daily/a.md": "a",
          "lone/lone.md": "# Lone\n",
          "lone/b.md": "b",
        },
      },
      { orphans: { ignore_link_sources: ["top/daily/daily.md", "lone/**"] } },
    );
    expect(p.get("top/daily/a.md")?.tool_args).toMatchObject({ path: "top/top.md" });
    expect(p.get("lone/b.md")).toMatchObject({ tool: "suggest_links" });
  });

  it("refuses an unknown key", async () => {
    h = makeWikiHarness({ files });
    const r = await h.call("lint_wiki", { orphans: { folder: "x" } });
    expect(r.ok).toBe(false);
  });
});
