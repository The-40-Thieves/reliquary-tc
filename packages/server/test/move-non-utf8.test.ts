// A move writes notes back as text, and decoding a file that is not UTF-8 turns each invalid byte into
// U+FFFD. The moved note, a copy of one, and every note whose link was repointed used to be saved that
// way while the call reported success. A file's bytes must survive a move or the move must not happen.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issueElicitToken } from "../src/elicit";
import { buildBulkTools } from "../src/tools/m6/bulk-tools";
import * as writeBatch from "../src/vault/write-batch";
import { type M3Vault, makeM3Vault } from "./m3-helpers";
import { type M6Vault, type M6VaultOptions, makeM6Vault } from "./m6-helpers";

/** "café" as Windows-1252 or Latin-1 stores it: the lone 0xE9 is not UTF-8. */
const latin1 = (text: string): Buffer => Buffer.from(text, "latin1");
const LINKER = latin1("see [[a]], caf\u00e9\n");
const SOURCE = latin1("# caf\u00e9\n");

type Files = Record<string, string | Buffer>;
type Vault = Pick<M3Vault | M6Vault, "root" | "id" | "db" | "exists" | "call" | "cleanup">;

let open: Vault | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  open?.cleanup();
  open = undefined;
});

const bytesOf = (v: Vault, rel: string): Buffer => readFileSync(join(v.root, rel));

/** Lays the files out as text first (which makes their folders), then puts the exact bytes in place. */
function withBytes<T extends Vault>(files: Files, make: (text: Record<string, string>) => T): T {
  const v = make(Object.fromEntries(Object.keys(files).map((rel) => [rel, ""])));
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(v.root, rel), content);
  open = v;
  return v;
}

/** Calls the tool, confirming when it asks: a move across folders or over an existing note does. */
async function confirmed(
  v: Vault,
  toolName: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const input = { vault: v.id, ...args };
  const first = await v.call(toolName, input);
  if (first.ok || first.error.code !== "elicit_required") return first;
  const { args_hash: argsHash } = first.error.details as { args_hash: string };
  const token = { vaultId: v.id, toolName, argsHash, caller: "test" };
  return v.call(toolName, input, { elicitToken: issueElicitToken(v.db, token) });
}

const noteVault = (files: Files, acl?: M6VaultOptions["acl"]): M6Vault =>
  withBytes(files, (text) =>
    makeM6Vault({
      files: text,
      ...(acl ? { acl } : {}),
      register: (registry, deps) => {
        for (const t of buildBulkTools(deps)) registry.register(t);
      },
    }),
  );

const attachmentVault = (files: Files): M3Vault =>
  withBytes(files, (text) => makeM3Vault({ files: text }));

function refusal(r: ToolResult): { message: string; details?: Record<string, unknown> } {
  if (r.ok) throw new Error(`expected a refusal, got ${JSON.stringify(r.data)}`);
  expect(r.error.code).toBe("invalid_input");
  return r.error as { message: string; details?: Record<string, unknown> };
}

function dataOf(r: ToolResult): Record<string, unknown> {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.data as Record<string, unknown>;
}

describe.each(["move_note", "copy_note"])("%s and a source that is not UTF-8 text", (tool) => {
  it.each([
    ["a note in an older encoding", "a.md", "b.md", SOURCE],
    ["an attachment", "dir/a.png", "a.png", Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00])],
  ])("refuses %s and touches nothing", async (_what, from, to, bytes) => {
    const v = noteVault({ [from]: bytes });
    const error = refusal(await confirmed(v, tool, { from, to }));
    expect(error.message).toMatch(/not UTF-8/);
    expect(error.message).toContain("move_attachment");
    expect(bytesOf(v, from)).toEqual(bytes);
    expect(v.exists(to)).toBe(false);
  });

  it("refuses before the destination it would overwrite is put in the trash", async () => {
    const v = noteVault({ "a.md": SOURCE, "b.md": "kept\n" });
    refusal(await confirmed(v, tool, { from: "a.md", to: "b.md", overwrite: true }));
    expect(bytesOf(v, "b.md").toString()).toBe("kept\n");
    expect(v.exists(".trash")).toBe(false);
  });

  it("still carries UTF-8 text over byte for byte", async () => {
    const bytes = Buffer.from("\ufeff# caf\u00e9 \ufffd \u{1f600}\r\n");
    const v = noteVault({ "a.md": bytes });
    dataOf(await confirmed(v, tool, { from: "a.md", to: "b.md" }));
    expect(bytesOf(v, "b.md")).toEqual(bytes);
  });
});

describe("move_note and a source replaced while the move is under way", () => {
  // Decoded, the replacement reads the same as the original: only its bytes differ.
  it("keeps bytes swapped in after the last re-check", async () => {
    const swapped = Buffer.from([0x78, 0xff, 0x0a]);
    const v = noteVault({ "a.md": "x\ufffd\n", "link.md": "[[a]]\n" });
    const real = writeBatch.applyWriteBatch;
    vi.spyOn(writeBatch, "applyWriteBatch").mockImplementationOnce((writes, hooks) =>
      real(writes, {
        ...hooks,
        beforeCommit: () => {
          hooks?.beforeCommit?.();
          writeFileSync(join(v.root, "a.md"), swapped);
        },
      }),
    );
    refusal(await confirmed(v, "move_note", { from: "a.md", to: "b.md" }));
    expect(bytesOf(v, "a.md")).toEqual(swapped);
    expect(v.exists("b.md")).toBe(false);
    expect(bytesOf(v, "link.md").toString()).toBe("[[a]]\n");
  });
});

describe("move_note and a linking note that is not UTF-8 text", () => {
  const MOVE = { from: "a.md", to: "b.md" };

  it("refuses the move, names the note and changes nothing", async () => {
    const v = noteVault({ "a.md": "body\n", "link.md": LINKER, "ok.md": "[[a]]\n" });
    const error = refusal(await confirmed(v, "move_note", { ...MOVE }));
    expect(error.details).toMatchObject({ note: "link.md" });
    expect(error.message).toMatch(/link\.md.*not UTF-8/);
    expect(bytesOf(v, "link.md")).toEqual(LINKER);
    expect(bytesOf(v, "ok.md").toString()).toBe("[[a]]\n");
    expect([v.exists("a.md"), v.exists("b.md")]).toEqual([true, false]);
  });

  it("does not name a linking note the caller may not read", async () => {
    const v = noteVault(
      { "a.md": "body\n", "secret/link.md": LINKER },
      { readPaths: ["*.md"], writePaths: ["**"], deletePaths: ["**"] },
    );
    const error = refusal(await confirmed(v, "move_note", { ...MOVE }));
    expect(error.details).toMatchObject({ hidden_notes: true });
    expect(JSON.stringify(error)).not.toContain("secret");
    expect(bytesOf(v, "secret/link.md")).toEqual(LINKER);
    expect(v.exists("a.md")).toBe(true);
  });

  it("moves the note when backlinks are not updated", async () => {
    const v = noteVault({ "a.md": "body\n", "link.md": LINKER });
    const input = { ...MOVE, update_backlinks: false };
    dataOf(await confirmed(v, "move_note", input));
    expect(bytesOf(v, "link.md")).toEqual(LINKER);
    expect(v.exists("b.md")).toBe(true);
  });

  it("is not stopped by one that does not link to the moved note", async () => {
    const other = latin1("see [[c]], caf\u00e9\n");
    const v = noteVault({ "a.md": "body\n", "c.md": "c\n", "other.md": other, "ok.md": "[[a]]\n" });
    dataOf(await confirmed(v, "move_note", { ...MOVE }));
    expect(bytesOf(v, "other.md")).toEqual(other);
    expect(bytesOf(v, "ok.md").toString()).toBe("[[b]]\n");
  });

  // Every reader here decodes notes as UTF-8, so this link names "caf\ufffd", not the moved note.
  it("is not stopped by a link whose own name is not UTF-8: it never resolved", async () => {
    const link = latin1("see [[caf\u00e9]]\n");
    const files = { "caf\u00e9.md": "body\n", "link.md": link, "ok.md": "[[caf\u00e9]]\n" };
    const v = noteVault(files);
    const before = await v.call("get_backlinks", { vault: v.id, path: "caf\u00e9.md" });
    expect(JSON.stringify(dataOf(before))).toContain("ok.md");
    expect(JSON.stringify(dataOf(before))).not.toContain("link.md");
    dataOf(await confirmed(v, "move_note", { from: "caf\u00e9.md", to: "b.md" }));
    expect(bytesOf(v, "link.md")).toEqual(link);
    expect(v.exists("b.md")).toBe(true);
  });

  it("is not stopped by an immutable one, which is reported as left alone", async () => {
    const v = noteVault(
      { "a.md": "body\n", "raw/link.md": LINKER },
      { immutablePaths: ["raw/**"] },
    );
    const data = dataOf(await confirmed(v, "move_note", { ...MOVE }));
    expect(data.immutable_not_updated).toEqual(["raw/link.md"]);
    expect(bytesOf(v, "raw/link.md")).toEqual(LINKER);
  });
});

describe("bulk_move_notes and a linking note that is not UTF-8 text", () => {
  it.each([true, false])("leaves it alone and says so (dry_run: %s)", async (dry_run) => {
    const v = noteVault({ "a.md": "body\n", "link.md": LINKER, "ok.md": "[[a]]\n" });
    const moves = [{ from: "a.md", to: "b.md" }];
    const data = dataOf(await confirmed(v, "bulk_move_notes", { moves, dry_run }));
    expect(data.results).toEqual([{ ...moves[0], ok: true, backlinks_updated: 1 }]);
    expect(data.unreadable_skipped).toBe(1);
    expect(bytesOf(v, "link.md")).toEqual(LINKER);
    expect(bytesOf(v, "ok.md").toString()).toBe(dry_run ? "[[a]]\n" : "[[b]]\n");
  });

  it("reports an immutable one as immutable, not as unreadable", async () => {
    const v = noteVault(
      { "a.md": "body\n", "raw/link.md": LINKER },
      { immutablePaths: ["raw/**"] },
    );
    const moves = [{ from: "a.md", to: "b.md" }];
    const data = dataOf(await confirmed(v, "bulk_move_notes", { moves, dry_run: false }));
    expect(data.immutable_not_updated).toEqual(["raw/link.md"]);
    expect(data.unreadable_skipped).toBeUndefined();
    expect(bytesOf(v, "raw/link.md")).toEqual(LINKER);
  });
});

describe("move_attachment and a referencing note that is not UTF-8 text", () => {
  const PIC = Buffer.from([0x89, 0x50, 0xff, 0x00]);
  const NOTE = latin1("![[pic.png]] caf\u00e9\n");
  const MOVE = { from: "pic.png", to: "img.png" };

  it("refuses the move, names the note and changes nothing", async () => {
    const v = attachmentVault({ "pic.png": PIC, "n.md": NOTE });
    const error = refusal(await confirmed(v, "move_attachment", { ...MOVE }));
    expect(error.details).toMatchObject({ note: "n.md" });
    expect(bytesOf(v, "n.md")).toEqual(NOTE);
    expect(bytesOf(v, "pic.png")).toEqual(PIC);
    expect(v.exists("img.png")).toBe(false);
  });

  it("moves the file when references are not updated", async () => {
    const v = attachmentVault({ "pic.png": PIC, "n.md": NOTE });
    const input = { ...MOVE, update_references: false };
    dataOf(await confirmed(v, "move_attachment", input));
    expect(bytesOf(v, "n.md")).toEqual(NOTE);
    expect(bytesOf(v, "img.png")).toEqual(PIC);
  });
});
