// The link rules of a conventions layer (`links.style`, `links.dangling`, `links.parent`): how the
// block is parsed, which links each rule judges, how the rules inherit, what an edit adds, what a
// caller with a narrow read ACL learns, and where get_conventions and lint_wiki show them.
import { linkSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { checkNote } from "../src/conventions/check";
import { parseConventionsLayer } from "../src/conventions/parse";
import { resolveConventions } from "../src/conventions/resolve";
import { parseNoteLenient } from "../src/vault/frontmatter";
import { extractNoteLinks } from "../src/vault/links";
import { confirmedCall, withVault } from "./conventions-helpers";
import { makeWikiHarness, type WikiHarness } from "./wiki-test-helpers";

const layer = (body: string): string => `---\nconventions:\n  version: 1\n${body}\n---\n`;
const links = (body: string): string => layer(`  links:\n${body}`);
const ALL = (severity: string): string =>
  links(`    style: wikilink\n    dangling: false\n    parent: true\n    severity: ${severity}`);

describe("parsing the link rules", () => {
  it("reads each rule and its level", () => {
    const { layer: parsed, warnings } = parseConventionsLayer(
      links(
        "    style: Wikilink\n    dangling: false\n    parent: [up, source]\n    severity: { style: block, '*': warn }",
      ),
      "SCHEMA.md",
    );
    expect(warnings).toEqual([]);
    expect(parsed).toMatchObject({
      linkStyle: "wikilink",
      danglingLinks: false,
      linkParent: ["up", "source"],
      linkSeverity: { style: "block", "*": "warn" },
    });
  });

  it("reports each bad value and still applies the rest of the layer", () => {
    const { layer: parsed, warnings } = parseConventionsLayer(
      links(
        "    style: markdown\n    dangling: sometimes\n    parent: { a: b }\n    on_rename: [keep_alias]\n" +
          "    severity: loud\n  frontmatter:\n    required: [type]",
      ),
      "SCHEMA.md",
    );
    expect(warnings).toEqual([
      "`conventions.links.on_rename` is not supported yet; ignored",
      "`conventions.links.style` must be wikilink; ignored",
      "`conventions.links.dangling` must be true or false; ignored",
      "`conventions.links.parent` must be a list of values; ignored",
      "`conventions.links.severity` must be warn or block, or a map of style/dangling/parent to one; dropped",
    ]);
    expect(parsed?.required).toEqual(["type"]);
    expect(parsed).not.toHaveProperty("linkStyle");
    expect(parsed).not.toHaveProperty("danglingLinks");
    expect(parsed).not.toHaveProperty("linkParent");
    expect(parsed).not.toHaveProperty("linkSeverity");
  });

  it("links that is not a map is ignored with a warning", () => {
    const { layer: parsed, warnings } = parseConventionsLayer(layer("  links: wikilink"), "S.md");
    expect(parsed).not.toHaveProperty("linkStyle");
    expect(warnings).toEqual(["`conventions.links` must be a map; ignored"]);
  });
});

/** The notes the unit cases link to, by the name a link resolves them under. */
const KNOWN: Record<string, string> = {
  f: "F/F.md",
  target: "F/target.md",
  far: "Other/far.md",
  other: "Other/Other.md",
  "my note": "F/My Note.md",
};
const resolve = (target: string): string | undefined =>
  KNOWN[(target.split("/").pop() ?? "").replace(/\.md$/i, "").toLowerCase()];

/** `[code, first value]` of every warning checkNote gives `text` at `path` under every link rule. */
async function judged(path: string, text: string, lookup = true): Promise<unknown[]> {
  return withVault({ files: { "SCHEMA.md": ALL("warn") } }, async (v) => {
    const scope = { root: v.root, vaultId: v.id, acl: undefined, grantedScopes: ["*"] };
    const note = parseNoteLenient(text, path);
    const facts = { links: extractNoteLinks(note), ...(lookup ? { resolve } : {}) };
    return checkNote(resolveConventions(scope, path), path, note.frontmatter, undefined, facts).map(
      (w) => [w.code, w.values?.[0]],
    );
  });
}
const PARENT = ["link_parent_missing", undefined];

describe("which links each rule judges", () => {
  it.each([
    ["wikilinks to notes that exist", "[[target]] and up to [[F]]", []],
    [
      "Markdown links to notes, with or without .md",
      "[[F]] [a](target.md) [b](Other/far) [c](My%20Note.md#part)",
      [
        ["link_not_wikilink", "target.md"],
        ["link_not_wikilink", "Other/far"],
        ["link_not_wikilink", "My Note.md"],
      ],
    ],
    [
      "external URLs, attachments, anchors and links in code",
      "[[F]] [s](https://e.com/a.md) [m](mailto:a@b.c) ![i](pic.png) [p](doc.pdf) [h](#top) ![[pic.png]]\n" +
        "```\n[x](gone.md) [[gone]]\n```\nand `[[gone]]` inline",
      [],
    ],
    [
      "links to no note, once per target, heading and alias aside",
      "[[F]] [[gone]] ![[gone-too]] [[Gone|again]] [[target#Heading]] [[target|alias]]",
      [
        ["link_dangling", "gone"],
        ["link_dangling", "gone-too"],
      ],
    ],
    [
      "a Markdown link to no note breaks both rules",
      "[[F]] [x](missing.md#part)",
      [
        ["link_not_wikilink", "missing.md"],
        ["link_dangling", "missing.md"],
      ],
    ],
    ["a link to itself is not dangling", "[[n]] [[F/n]] [[F]]", []],
  ])("%s", async (_name, text, expected) => {
    expect(await judged("F/n.md", text)).toEqual(expected);
  });
});

describe("parent links, properties and embeds", () => {
  it.each([
    ["no link to the folder's index note", "see [[target]] and [[Other]]", [PARENT]],
    ["a link in a parent property", '---\nup: "[[far]]"\n---\nbody', []],
    ["a link in another property", '---\nrelated: "[[far]]"\n---\nbody', [PARENT]],
    [
      "an attachment in a parent property is no parent",
      '---\nup: "![[photo.png]]"\n---\n',
      [PARENT],
    ],
    [
      "a Markdown embed of a note is not a wikilink; a wikilink embed is",
      "[[F]] ![a](target.md) ![[target]] ![i](pic.png)",
      [["link_not_wikilink", "target.md"]],
    ],
    [
      "a dangling link in a property",
      '---\nparent: "[[ghost]]"\n---\n',
      [["link_dangling", "ghost"]],
    ],
  ])("%s", async (_name, text, expected) => {
    expect(await judged("F/n.md", text)).toEqual(expected);
  });

  it.each(["F/F.md", "F/index.md", "F/README.md", "readme.md"])(
    "%s is an index note and needs no parent link",
    async (path) => {
      expect(await judged(path, "the top of its folder")).toEqual([]);
    },
  );

  it("without a lookup only the style rule gives a verdict; without links none does", async () => {
    expect(await judged("F/n.md", "[a](target.md) [[gone]]", false)).toEqual([
      ["link_not_wikilink", "target.md"],
    ]);
    await withVault({ files: { "SCHEMA.md": ALL("block") } }, async (v) => {
      const scope = { root: v.root, vaultId: v.id, acl: undefined, grantedScopes: ["*"] };
      expect(checkNote(resolveConventions(scope, "F/n.md"), "F/n.md", null)).toEqual([]);
    });
  });
});

const TREE = {
  "SCHEMA.md": ALL("block"),
  "Narrow/SCHEMA.md": links("    parent: [source]\n    severity: { dangling: warn }"),
  "Free/SCHEMA.md": links(
    "    style: null\n    dangling: true\n    parent: false\n    severity: null",
  ),
};
const effectiveLinks = (r: ToolResult): unknown =>
  r.ok ? (r.data as { effective: { links?: unknown } }).effective.links : r.error.code;

describe("inheritance and get_conventions", () => {
  it("the nearest layer replaces a rule, and each rule names the layer that set it", async () => {
    await withVault({ files: TREE }, async (v) => {
      const r = await v.call("get_conventions", { vault: "test", path: "Narrow/a.md" });
      expect(effectiveLinks(r)).toEqual({
        style: { value: "wikilink", source: "SCHEMA.md" },
        dangling: { value: false, source: "SCHEMA.md" },
        parent: { values: ["source"], source: "Narrow/SCHEMA.md" },
        severity: {
          "*": { value: "block", source: "SCHEMA.md" },
          dangling: { value: "warn", source: "Narrow/SCHEMA.md" },
        },
      });
      const scope = { root: v.root, vaultId: v.id, acl: undefined, grantedScopes: ["*"] };
      const note = parseNoteLenient('---\nup: "[[x]]"\n---\n[a](b.md)', "Narrow/a.md");
      const facts = { links: extractNoteLinks(note), resolve: () => undefined };
      const eff = resolveConventions(scope, "Narrow/a.md");
      const got = checkNote(eff, "Narrow/a.md", note.frontmatter, undefined, facts);
      expect(got.map((w) => [w.code, w.values?.[0], w.level, w.source])).toEqual([
        ["link_not_wikilink", "b.md", "block", "SCHEMA.md"],
        ["link_dangling", "x", "warn", "SCHEMA.md"],
        ["link_dangling", "b.md", "warn", "SCHEMA.md"],
        ["link_parent_missing", undefined, "block", "Narrow/SCHEMA.md"],
      ]);
    });
  });

  it("null, true and false remove an inherited rule; concise output drops the sources", async () => {
    await withVault({ files: TREE }, async (v) => {
      const free = await v.call("get_conventions", { vault: "test", path: "Free" });
      expect(effectiveLinks(free)).toBeUndefined();
      const root = await v.call("get_conventions", { vault: "test", response_format: "concise" });
      expect(effectiveLinks(root)).toEqual({
        style: { value: "wikilink" },
        dangling: { value: false },
        parent: { values: ["up", "parent"] },
        severity: { "*": { value: "block" } },
      });
    });
  });
});

interface Flag {
  code: string;
  values?: string[];
  level: string;
  message: string;
}
const flagsOf = (r: ToolResult): Flag[] => {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return (r.data as { conventions?: { warnings?: Flag[] } }).conventions?.warnings ?? [];
};
const refusedFor = (r: ToolResult): unknown[] =>
  r.ok
    ? ["ok"]
    : [
        r.error.code,
        ...(r.error.details as { violations: Flag[] }).violations.map((x) => x.values?.[0]),
      ];
const targets = (flags: Flag[]): unknown[] => flags.map((w) => [w.code, w.values?.[0]]);
const upsert = (hh: WikiHarness, path: string, content: string) =>
  confirmedCall(hh.v, "write_note", { vault: "test", mode: "upsert", path, content });

describe("an edit is refused only for the bad links it adds", () => {
  const OLD = "Old: [[gone]] and [o](old-style.md).\n";
  const files = {
    "Strict/SCHEMA.md": links("    style: wikilink\n    dangling: false\n    severity: block"),
    "Strict/old.md": OLD,
    "Strict/t.md": "a note to link to\n",
  };

  it("an edit that keeps the old bad links passes, and still reports them", async () => {
    const hh = makeWikiHarness({ conventions: true, files });
    const kept = await upsert(hh, "Strict/old.md", `${OLD}More: [[t]] and [[Gone]] again.\n`);
    expect(targets(flagsOf(kept))).toEqual([
      ["link_not_wikilink", "old-style.md"],
      ["link_dangling", "gone"],
      ["link_dangling", "old-style.md"],
    ]);
    expect(flagsOf(kept).every((w) => w.level === "block")).toBe(true);
    const appended = await hh.call("append_note", {
      path: "Strict/old.md",
      content: "And [[t]].\n",
    });
    expect(targets(flagsOf(appended))).toHaveLength(3);
  });

  it("an edit that adds a second bad link is refused, naming only the new one", async () => {
    const hh = makeWikiHarness({ conventions: true, files });
    const dangling = await upsert(hh, "Strict/old.md", `${OLD}New: [[also-gone]].\n`);
    expect(refusedFor(dangling)).toEqual(["convention_blocked", "also-gone"]);
    const styled = await hh.call("append_note", { path: "Strict/old.md", content: "[n](t.md)\n" });
    expect(refusedFor(styled)).toEqual(["convention_blocked", "t.md"]);
    expect(hh.v.read("Strict/old.md")).toBe(OLD);
    expect(flagsOf(await upsert(hh, "Strict/old.md", "Fixed: [[t]].\n"))).toEqual([]);
  });

  it("a copy within the rules keeps its bad links; one from outside them is refused", async () => {
    const hh = makeWikiHarness({ conventions: true, files: { ...files, "Inbox/in.md": OLD } });
    const copy = (from: string, to: string) =>
      confirmedCall(hh.v, "copy_note", { vault: "test", from, to });
    expect(refusedFor(await copy("Strict/old.md", "Strict/Sub/old-2.md"))).toEqual(["ok"]);
    expect((await copy("Inbox/in.md", "Strict/in.md")).ok).toBe(false);
    expect(hh.v.exists("Strict/in.md")).toBe(false);
  });
});

describe("a caller learns nothing about notes it cannot read", () => {
  const files = (level: string) => ({
    "Strict/SCHEMA.md": links(`    dangling: false\n    severity: ${level}`),
    "Secret/hidden.md": "a note the narrow caller cannot read\n",
  });
  const narrow = { readPaths: ["Strict/**"], writePaths: ["Strict/**"] };
  const NOTE = { path: "Strict/a.md", content: "See [[hidden]] and [[ghost]].\n" };
  const create = (hh: WikiHarness) => hh.call("write_note", { mode: "create", ...NOTE });

  it("a link to an unreadable note is reported exactly as a link to no note", async () => {
    const hh = makeWikiHarness({ conventions: true, files: files("warn"), acl: narrow });
    const made = await create(hh);
    const flags = flagsOf(made);
    expect(targets(flags)).toEqual([
      ["link_dangling", "hidden"],
      ["link_dangling", "ghost"],
    ]);
    const shape = flags.map((w) => w.message.replace(w.values?.[0] ?? "", "X"));
    expect(shape[0]).toBe(shape[1]);
    expect(JSON.stringify(made)).not.toContain("Secret");
    const lint = await hh.data("lint_wiki", { checks: ["conventions"] });
    expect(JSON.stringify(lint)).not.toContain("Secret");
    expect(targets(lint.proposals[0].evidence.warnings)).toEqual(targets(flags));
  });

  it("a hard link to the hidden note, which read_note refuses, is no link target either", async () => {
    const hh = makeWikiHarness({ conventions: true, files: files("warn"), acl: narrow });
    mkdirSync(join(hh.v.root, "Strict", "Linked"), { recursive: true });
    linkSync(
      join(hh.v.root, "Secret", "hidden.md"),
      join(hh.v.root, "Strict", "Linked", "hidden.md"),
    );
    expect(targets(flagsOf(await create(hh)))).toHaveLength(2);
  });

  it("under a block rule both links refuse the write; a caller who can read the note keeps it", async () => {
    const blocked = makeWikiHarness({ conventions: true, files: files("block"), acl: narrow });
    const refused = await create(blocked);
    expect(refusedFor(refused)).toEqual(["convention_blocked", "hidden", "ghost"]);
    expect(JSON.stringify(refused)).not.toContain("Secret");
    const open = makeWikiHarness({ conventions: true, files: files("warn") });
    expect(targets(flagsOf(await create(open)))).toEqual([["link_dangling", "ghost"]]);
  });
});

describe("lint_wiki sweeps the link rules", () => {
  it("proposes a fix for each note that breaks one, resolving links across the whole vault", async () => {
    const hh = makeWikiHarness({
      files: {
        "SCHEMA.md": links(
          "    style: wikilink\n    dangling: false\n    parent: true\n    severity: { dangling: block }",
        ),
        "wiki/wiki.md": "The index: [[fine]].\n",
        "wiki/fine.md": "Up [[wiki]], across [[outside]].\n",
        "wiki/md-style.md": "Up [[wiki]] and [f](fine.md).\n",
        "wiki/broken.md": "Up [[wiki]] then [[ghost]].\n",
        "wiki/lost.md": "No links at all.\n",
        "notes/outside.md": "---\nup: '[[wiki]]'\n---\nOutside the linted folder.\n",
      },
    });
    const d = (await hh.data("lint_wiki", { checks: ["conventions"], folder: "wiki" })) as {
      proposals: { kind: string; subject: string; tool: string; detail: string; evidence: any }[];
    };
    const found = Object.fromEntries(
      d.proposals
        .filter((p) => p.kind === "conventions")
        .map((p) => [p.subject, [p.tool, ...targets(p.evidence.warnings)]]),
    );
    expect(found).toEqual({
      "wiki/broken.md": ["patch_note", ["link_dangling", "ghost"]],
      "wiki/md-style.md": ["patch_note", ["link_not_wikilink", "fine.md"]],
      "wiki/lost.md": ["patch_note", ["link_parent_missing", undefined]],
    });
    expect(d.proposals[0]).toMatchObject({ subject: "wiki/broken.md" });
    expect(d.proposals[0]?.detail).toContain("(1 blocking)");
  });
});
