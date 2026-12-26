// An edit reads a note as text and writes the whole note back, and decoding a file that is not UTF-8
// turns each invalid byte into U+FFFD. Such an edit used to destroy bytes it had no business touching
// while the call reported success. It must refuse, and leave the file exactly as it was.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildBulkTools } from "../src/tools/m6/bulk-tools";
import { contentHash } from "../src/vault/paths";
import { makeM3Vault } from "./m3-helpers";
import { makeM4Vault } from "./m4-helpers";
import { makeM5Vault } from "./m5-helpers";
import { makeM6Vault } from "./m6-helpers";
import {
  type BytesVault,
  bytesOf,
  confirmed,
  dataOf,
  latin1,
  refusal as refused,
} from "./non-utf8-helpers";
import { makeWikiHarness } from "./wiki-test-helpers";

type Args = Record<string, unknown>;
type Vault = BytesVault;
type Files = Record<string, string>;

let open: Vault | undefined;
afterEach(() => {
  open?.cleanup();
  open = undefined;
});
function opened<T extends Vault>(v: T): T {
  open = v;
  return v;
}

const WORD = "caf\u00e9";
const put = (v: Vault, rel: string, bytes: Buffer): void => writeFileSync(join(v.root, rel), bytes);

function refusal(r: Awaited<ReturnType<typeof confirmed>>): ReturnType<typeof refused> {
  const error = refused(r);
  expect(error.message).toMatch(/not UTF-8/);
  return error;
}

const notes = (files: Files): Vault =>
  makeM6Vault({
    files,
    register: (registry, deps) => {
      for (const t of buildBulkTools(deps)) registry.register(t);
    },
  });
const structured = (files: Files): Vault => makeM3Vault({ files });
const tasks = (files: Files): Vault => makeM4Vault({ files });

const NOTE = `---\ntags: [old]\n---\n# H\n\n${WORD} [[nowhere]] #old\n`;
const BOARD = `---\nkanban-plugin: board\n---\n\n## Todo\n\n- [ ] ${WORD}\n\n## Done\n\n`;
const TABLE = `${WORD}\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n`;
const BASE = `# ${WORD}\nviews:\n  - type: table\n    name: ${WORD}\n`;
const CANVAS = `{"nodes":[{"id":"1","type":"text","text":"${WORD}","x":0,"y":0,"width":9,"height":9}],"edges":[]}`;
const BOOKMARKS = `{"items":[{"type":"file","path":"${WORD}.md"},{"type":"file","path":"b.md"}]}`;
const WORKSPACES = `{"workspaces":{"${WORD}":{},"w":{}}}`;
const DAY = "2026-01-02";
const RC = ".obsidian";

type Case = [tool: string, make: (f: Files) => Vault, path: string, text: string, args: Args];
const EDITS: Case[] = [
  ["append_note", notes, "n.md", NOTE, { path: "n.md", content: "more" }],
  [
    "patch_note",
    notes,
    "n.md",
    NOTE,
    { path: "n.md", operation: "append", target_heading: "H", content: "more" },
  ],
  ["add_tag", notes, "n.md", NOTE, { path: "n.md", tag: "new" }],
  ["remove_tag", notes, "n.md", NOTE, { path: "n.md", tag: "old" }],
  [
    "update_frontmatter",
    notes,
    "n.md",
    NOTE,
    { path: "n.md", operation: "set", key: "k", value: 1 },
  ],
  ["prune_hub_links", notes, "n.md", NOTE, { path: "n.md", dry_run: false }],
  [
    "rewrite_link",
    notes,
    "n.md",
    NOTE,
    { from_target: "nowhere", to_target: "there", dry_run: false },
  ],
  ["add_kanban_card", structured, "k.md", BOARD, { path: "k.md", column: "Todo", text: "x" }],
  [
    "move_kanban_card",
    structured,
    "k.md",
    `${BOARD}- [ ] x\n`,
    { path: "k.md", from_column: "Done", to_column: "Todo", card_text: "x" },
  ],
  ["insert_table_row", structured, "t.md", TABLE, { path: "t.md", values: ["3", "4"] }],
  [
    "update_base",
    structured,
    "b.base",
    BASE,
    { path: "b.base", patch: { add_views: [{ type: "table", name: "new" }] } },
  ],
  [
    "update_canvas",
    structured,
    "c.canvas",
    CANVAS,
    { path: "c.canvas", update_nodes: { "1": { x: 5 } } },
  ],
  [
    "append_to_periodic_note",
    structured,
    `${DAY}.md`,
    `${WORD}\n`,
    { period: "daily", date: DAY, content: "more" },
  ],
  [
    "add_bookmark",
    structured,
    `${RC}/bookmarks.json`,
    BOOKMARKS,
    { bookmark: { type: "file", path: "n.md" } },
  ],
  ["remove_bookmark", structured, `${RC}/bookmarks.json`, BOOKMARKS, { match: { path: "b.md" } }],
  ["save_workspace", structured, `${RC}/workspaces.json`, WORKSPACES, { name: "x", layout: {} }],
  ["open_workspace", structured, `${RC}/workspaces.json`, WORKSPACES, { name: "w" }],
  [
    "update_task",
    tasks,
    "n.md",
    `- [ ] do it\n${WORD}\n`,
    { path: "n.md", line: 1, set: { status: "done" } },
  ],
];

describe.each(EDITS)("%s", (tool, make, path, text, args) => {
  it("refuses a file that is not UTF-8 and leaves its bytes alone", async () => {
    const v = opened(make({ [path]: "" }));
    put(v, path, latin1(text));
    const error = refusal(await confirmed(v, tool, args));
    expect(JSON.stringify(error.details)).toContain(path);
    expect(bytesOf(v, path)).toEqual(latin1(text));
  });

  it("still edits a UTF-8 one, keeping every other character", async () => {
    // U+FFFD and an emoji: valid UTF-8 that a check on the decoded text would mistake for damage.
    const rich = text.replace(WORD, `${WORD}\ufffd\u{1f600}`);
    const v = opened(make({ [path]: rich }));
    dataOf(await confirmed(v, tool, args));
    const after = bytesOf(v, path);
    expect(after).not.toEqual(Buffer.from(rich));
    if (tool !== "update_base") expect(after.toString()).toContain(`${WORD}\ufffd\u{1f600}`);
  });
});

describe("append_note", () => {
  it("refuses before a snapshot is taken or the idempotency key is spent", async () => {
    const v = opened(notes({ "n.md": "" }));
    put(v, "n.md", latin1(NOTE));
    const input = { path: "n.md", content: "x", options: { idempotency_key: "k1" } };
    refusal(await confirmed(v, "append_note", input));
    put(v, "n.md", Buffer.from(NOTE));
    dataOf(await confirmed(v, "append_note", input));
    expect(bytesOf(v, "n.md").toString()).toBe(`${NOTE}x`);
  });

  it("keeps a byte order mark and CRLF line ends", async () => {
    const v = opened(notes({ "n.md": `\ufeff${WORD}\r\n` }));
    dataOf(await confirmed(v, "append_note", { path: "n.md", content: "x" }));
    expect(bytesOf(v, "n.md")).toEqual(Buffer.from(`\ufeff${WORD}\r\nx`));
  });
});

describe("write_note", () => {
  // The way out for a caller holding the converted text: nothing of the old file is written back.
  it("still replaces a note that is not UTF-8", async () => {
    const v = opened(notes({ "n.md": "" }));
    put(v, "n.md", latin1(NOTE));
    const input = { path: "n.md", content: NOTE, mode: "overwrite" };
    dataOf(await confirmed(v, "write_note", input));
    expect(bytesOf(v, "n.md")).toEqual(Buffer.from(NOTE));
  });
});

describe("rewrite_link", () => {
  const LINK = { from_target: "a", to_target: "b" };
  const linker = latin1(`[[a]] ${WORD}\n`);

  it.each([true, false])(
    "changes no note when one it must edit is not UTF-8 (dry_run: %s)",
    async (dry_run) => {
      const v = opened(notes({ "ok.md": "[[a]]\n", "x.md": "", "y.md": "" }));
      put(v, "x.md", linker);
      put(v, "y.md", linker);
      const error = refusal(await confirmed(v, "rewrite_link", { ...LINK, dry_run }));
      expect(error.details).toMatchObject({ notes: ["x.md", "y.md"], total: 2 });
      expect(bytesOf(v, "x.md")).toEqual(linker);
      expect(bytesOf(v, "ok.md").toString()).toBe("[[a]]\n");
    },
  );

  it("is not stopped by one that does not hold the link", async () => {
    const other = latin1(`[[c]] ${WORD}\n`);
    const v = opened(notes({ "ok.md": "[[a]]\n", "x.md": "" }));
    put(v, "x.md", other);
    dataOf(await confirmed(v, "rewrite_link", { ...LINK, dry_run: false }));
    expect(bytesOf(v, "x.md")).toEqual(other);
    expect(bytesOf(v, "ok.md").toString()).toBe("[[b]]\n");
  });
});

describe("bulk_set_property", () => {
  it("fails only the note that is not UTF-8", async () => {
    const v = opened(notes({ "bad.md": "", "ok.md": "ok\n" }));
    put(v, "bad.md", latin1(NOTE));
    const input = { paths: ["bad.md", "ok.md"], key: "k", value: 1 };
    const data = dataOf(await confirmed(v, "bulk_set_property", input));
    expect(data).toMatchObject({ succeeded: 1, failed: 1 });
    expect(JSON.stringify(data.results)).toMatch(/bad\.md.*not UTF-8/);
    expect(bytesOf(v, "bad.md")).toEqual(latin1(NOTE));
    expect(bytesOf(v, "ok.md").toString()).toContain("k: 1");
  });
});

describe("commit_wiki_page", () => {
  const page = { path: "wiki/New.md", mode: "create", body: "# New\n" };
  const base = { topic: "New", sources: [], patches: [] };
  const files = { "wiki/Old.md": "" };

  it("commits nothing when a note to patch is not UTF-8", async () => {
    const v = opened(makeWikiHarness({ files, wikiFolder: "wiki" }).v);
    const old = latin1(`${WORD}\n`);
    put(v, "wiki/Old.md", old);
    const patch = {
      path: "wiki/Old.md",
      prev_hash: contentHash(old.toString()),
      operation: "link",
    };
    refusal(await confirmed(v, "commit_wiki_page", { ...base, page, patches: [patch] }));
    expect(bytesOf(v, "wiki/Old.md")).toEqual(old);
    expect(() => bytesOf(v, "wiki/New.md")).toThrow(/ENOENT/);
  });

  // A later write that fails puts the page back from its text, which would not be its bytes.
  it("does not overwrite a page that is not UTF-8", async () => {
    const v = opened(makeWikiHarness({ files, wikiFolder: "wiki" }).v);
    const old = latin1(`${WORD}\n`);
    put(v, "wiki/Old.md", old);
    const over = { ...page, path: "wiki/Old.md", mode: "overwrite" };
    const prev_hash = contentHash(old.toString());
    refusal(await confirmed(v, "commit_wiki_page", { ...base, page: { ...over, prev_hash } }));
    expect(bytesOf(v, "wiki/Old.md")).toEqual(old);
  });
});

describe("an entity note that is not UTF-8", () => {
  const PERSON = "memory/person/Ann.md";
  const PROJECT = "memory/project/Ship.md";

  /** Ann works on Ship; Ann's note then gets a property saved in an older encoding. */
  async function setup(): Promise<{ v: Vault; ann: string; ship: string; bytes: Buffer }> {
    const v = opened(makeM5Vault());
    const make = async (type: string, name: string): Promise<string> =>
      dataOf(await confirmed(v, "create_entity", { type, name })).entity_id as string;
    const ann = await make("person", "Ann");
    const ship = await make("project", "Ship");
    const link = { source_id: ann, target_id: ship, relation_type: "works_on" };
    dataOf(await confirmed(v, "link_entities", link));
    const text = bytesOf(v, PERSON).toString().replace("---\n", `---\nplace: ${WORD}\n`);
    const bytes = latin1(text);
    put(v, PERSON, bytes);
    return { v, ann, ship, bytes };
  }

  it.each([
    ["add_observation", { observation: "tall" }],
    ["rename_entity", { new_name: "Bea" }],
    ["rename_entity", { status: "retired" }],
  ])("is refused by %s %o, and the entity stays as it was", async (tool, args) => {
    const { v, ann, bytes } = await setup();
    const get = async (): Promise<Args> => {
      const { as_of: _readAt, ...entity } = dataOf(
        await confirmed(v, "get_entity", { entity_id: ann }),
      );
      return entity;
    };
    const before = await get();
    refusal(await confirmed(v, tool, { entity_id: ann, ...args }));
    expect(bytesOf(v, PERSON)).toEqual(bytes);
    expect(await get()).toEqual(before);
  });

  it("stops the rename of an entity it links to, before anything changes", async () => {
    const { v, ship, bytes } = await setup();
    refusal(await confirmed(v, "rename_entity", { entity_id: ship, new_name: "Boat" }));
    expect(bytesOf(v, PERSON)).toEqual(bytes);
    expect(bytesOf(v, PROJECT).toString()).toContain("Ship");
  });

  it("can still be deleted: its bytes go to the trash untouched", async () => {
    const { v, ann, bytes } = await setup();
    const data = dataOf(await confirmed(v, "delete_entity", { entity_id: ann, cascade: true }));
    expect(bytesOf(v, data.trashed_to as string)).toEqual(bytes);
  });
});
