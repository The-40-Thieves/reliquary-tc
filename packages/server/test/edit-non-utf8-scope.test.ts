// The limits of the refusal in edit-non-utf8.test.ts: a call that saves nothing is not refused, a caller
// who may not read a note does not learn its encoding, and nobody is asked to approve a refused edit.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { contentHash } from "../src/vault/paths";
import { makeTestVault } from "./m1-helpers";
import { makeM3Vault } from "./m3-helpers";
import { makeM4Vault } from "./m4-helpers";
import { makeM6Vault } from "./m6-helpers";
import { type BytesVault, bytesOf, confirmed, dataOf, latin1, refusal } from "./non-utf8-helpers";
import { makeWikiHarness } from "./wiki-test-helpers";

const WORD = "caf\u00e9";
let open: BytesVault | undefined;
afterEach(() => {
  open?.cleanup();
  open = undefined;
});

/** A vault whose file at `rel` holds `text` as Latin-1. */
function holding<T extends BytesVault>(v: T, rel: string, text: string): T {
  open = v;
  writeFileSync(join(v.root, rel), latin1(text));
  return v;
}

const oneNote = (): BytesVault => makeM6Vault({ files: { "n.md": "" }, register: () => {} });

describe("a call that would save nothing", () => {
  const LINKS = `[[nowhere]] ${WORD}\n`;

  it("prune_hub_links previews what it would remove", async () => {
    const v = holding(oneNote(), "n.md", LINKS);
    const data = dataOf(await confirmed(v, "prune_hub_links", { path: "n.md" }));
    expect(data).toMatchObject({ dry_run: true, removed_count: 1 });
    expect(bytesOf(v, "n.md")).toEqual(latin1(LINKS));
  });

  it("prune_hub_links reports nothing to remove", async () => {
    const v = holding(oneNote(), "n.md", `${WORD}\n`);
    const input = { path: "n.md", dry_run: false };
    expect(dataOf(await confirmed(v, "prune_hub_links", input))).toMatchObject({
      removed_count: 0,
    });
    expect(bytesOf(v, "n.md")).toEqual(latin1(`${WORD}\n`));
  });

  it("remove_tag reports an absent tag", async () => {
    const v = holding(oneNote(), "n.md", `${WORD} #old\n`);
    const data = dataOf(await confirmed(v, "remove_tag", { path: "n.md", tag: "absent" }));
    expect(data).toMatchObject({ removed: 0 });
    expect(bytesOf(v, "n.md")).toEqual(latin1(`${WORD} #old\n`));
  });

  it("update_task leaves a task that is already as asked", async () => {
    const text = `- [ ] do it\n${WORD}\n`;
    const v = holding(makeM4Vault({ files: { "n.md": "" } }), "n.md", text);
    const input = { path: "n.md", line: 1, set: { status: "todo" } };
    dataOf(await confirmed(v, "update_task", input));
    expect(bytesOf(v, "n.md")).toEqual(latin1(text));
  });

  it("commit_wiki_page skips a patch for a note that already links the page", async () => {
    const text = `[[New]] ${WORD}\n`;
    const { v: vault } = makeWikiHarness({ files: { "wiki/Old.md": "" }, wikiFolder: "wiki" });
    const v = holding(vault, "wiki/Old.md", text);
    const prev_hash = contentHash(latin1(text).toString());
    const input = {
      topic: "New",
      sources: [],
      page: { path: "wiki/New.md", mode: "create", body: "# New\n" },
      patches: [{ path: "wiki/Old.md", prev_hash, operation: "link" }],
    };
    const data = dataOf(await confirmed(v, "commit_wiki_page", input));
    expect(data.patches).toMatchObject([{ path: "wiki/Old.md", applied: false }]);
    expect(bytesOf(v, "wiki/Old.md")).toEqual(latin1(text));
    expect(bytesOf(v, "wiki/New.md").toString()).toContain("# New");
  });
});

describe("a caller who may write a note but not read it", () => {
  const DAY = "2026-01-02";
  const append = { path: "n.md", content: `x${WORD}` };
  const daily = { period: "daily", date: DAY, content: `x${WORD}` };
  const only = (scope: string) => ({ grantedScopes: new Set([scope]) });
  const joined = (text: string) => Buffer.concat([latin1(text), Buffer.from(`\nx${WORD}`)]);

  it.each([
    ["append_note", () => oneNote(), "n.md", "write:notes", append],
    [
      "append_to_periodic_note",
      () => makeM3Vault({ files: { [`${DAY}.md`]: "" } }),
      `${DAY}.md`,
      "write:periodic",
      daily,
    ],
  ])(
    "%s keeps every byte and answers as it does for UTF-8",
    async (tool, make, rel, scope, args) => {
      const v = holding<BytesVault>(make(), rel, WORD);
      const input = { vault: v.id, ...args };
      const odd = dataOf(await v.call(tool, input, only(scope)));
      expect(bytesOf(v, rel)).toEqual(joined(WORD));

      writeFileSync(join(v.root, rel), WORD);
      const plain = dataOf(await v.call(tool, input, only(scope)));
      const { updated_at: _a, ...oddRest } = odd;
      const { updated_at: _b, ...plainRest } = plain;
      expect(oddRest).toEqual(plainRest);
    },
  );

  it("append_note gives the usual refusal for a prev_hash", async () => {
    const v = holding(oneNote(), "n.md", WORD);
    const input = { vault: v.id, ...append, prev_hash: contentHash("guess") };
    const error = refusal(await v.call("append_note", input, only("write:notes")));
    expect(error.message).not.toMatch(/UTF-8/);
    expect(bytesOf(v, "n.md")).toEqual(latin1(WORD));
  });

  // restore_note would write a snapshot of the decoded text over the bytes the append kept.
  it.each([
    ["no snapshot of a note that is not UTF-8", latin1(WORD), []],
    ["a snapshot of a UTF-8 note", Buffer.from(WORD), [{ op: "append_note" }]],
  ])("append_note takes %s", async (_name, bytes, rows) => {
    const snapshots = { enabled: true, retention: 10 };
    const v = holding(makeTestVault({ files: { "n.md": "" }, snapshots }), "n.md", "");
    writeFileSync(join(v.root, "n.md"), bytes);
    dataOf(await v.call("append_note", { vault: v.id, ...append }, only("write:notes")));
    expect(v.db.prepare("SELECT op FROM note_snapshots").all()).toEqual(rows);
  });

  // read:periodic lets this caller place text under a heading, which rewrites the note from its text.
  it("append_to_periodic_note still refuses under a heading", async () => {
    const text = `# H\n${WORD}\n# Z\n`;
    const v = holding(makeM3Vault({ files: { [`${DAY}.md`]: "" } }), `${DAY}.md`, text);
    const grantedScopes = new Set(["write:periodic", "read:periodic"]);
    const input = { vault: v.id, ...daily, heading: "H" };
    const error = refusal(await v.call("append_to_periodic_note", input, { grantedScopes }));
    expect(error.message).toMatch(/not UTF-8/);
    expect(bytesOf(v, `${DAY}.md`)).toEqual(latin1(text));
  });
});

describe("remove_bookmark", () => {
  const RC = ".obsidian/bookmarks.json";
  const text = `{"items":[{"type":"file","path":"${WORD}.md"},{"type":"file","path":"b.md"}]}`;
  const args = { match: { path: "b.md" } };

  it("refuses before it asks for approval", async () => {
    const v = holding(makeM3Vault({ files: { [RC]: "{}" } }), RC, text);
    const error = refusal(await v.call("remove_bookmark", { vault: v.id, ...args }));
    expect(error.message).toMatch(/not UTF-8/);
  });

  it("does not tell a caller who may not read it why", async () => {
    const v = holding(makeM3Vault({ files: { [RC]: "{}" } }), RC, text);
    const over = { grantedScopes: new Set(["delete:bookmarks"]) };
    const error = refusal(await v.call("remove_bookmark", { vault: v.id, ...args }, over));
    expect(error.message).not.toMatch(/UTF-8/);
  });
});
