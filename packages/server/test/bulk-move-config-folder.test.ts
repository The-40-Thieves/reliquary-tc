// bulk_move_notes takes sources and destinations outside the note walk (any extension, dot-folders)
// and rewrites links across the vault. None of that may reach a config folder, whether it has the
// default name, another one, or is an ordinary folder that a link makes one.
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAcls } from "../src/runtime/acl-build";
import { buildBulkTools } from "../src/tools/m6/bulk-tools";
import { ImmutableRewriteSkips } from "../src/vault/acl-path";
import { RewriteScan } from "../src/vault/move-plan";
import { type M6Vault, makeM6Vault } from "./m6-helpers";

const LINKS = "see [[dir/a]] and [[dir/b.txt]]\n";

let v: M6Vault | undefined;
afterEach(() => {
  v?.cleanup();
  v = undefined;
});

/** A vault whose config folder is `folder`; one without a dot is made one by a link. */
function vault(folder: string, handlerAclOnly = false) {
  const h = makeM6Vault({
    files: {
      [`${folder}/app.json`]: "{}",
      [`${folder}/links.md`]: LINKS,
      "dir/a.md": "note\n",
      "dir/b.txt": "text\n",
      "open.md": LINKS,
    },
    handlerAclOnly,
    register: (registry, deps) => {
      for (const t of buildBulkTools(deps)) registry.register(t);
    },
  });
  v = h;
  if (!folder.startsWith(".")) symlinkSync(join(h.root, folder), join(h.root, ".cfg"), "junction");
  const open = { readOnly: false, defaultScopes: [], rules: [] };
  const acl = buildAcls(open, [{ id: h.id, path: h.root }]).aclByVault.get(h.id);
  const move = (from: string, to: string, dry_run: boolean) =>
    h.callConfirmed(
      "bulk_move_notes",
      { vault: h.id, moves: [{ from, to }], overwrite: true, dry_run },
      { acl },
    );
  return { h, acl, move };
}

/** The refusal of a call, or of its only row when the call itself went through. */
function refusal(r: ToolResult): string {
  if (!r.ok) return r.error.code;
  const [row] = (r.data as { results: { ok: boolean; error?: { code: string } }[] }).results;
  return row?.ok ? "MOVED" : (row?.error?.code ?? "no error");
}

describe.each([".obsidian", ".obsidian-work", "settings"])("a config folder at %s", (folder) => {
  const moves = [
    ["a note as the source", `${folder}/links.md`, "out.md"],
    ["another file as the source", `${folder}/app.json`, "out.json"],
    ["a new destination", "dir/a.md", `${folder}/new.md`],
    ["a destination that exists", "dir/a.md", `${folder}/links.md`],
    ["another file moved in", "dir/b.txt", `${folder}/b.md`],
  ];

  it.each(moves)("is refused as %s", async (_label, from, to) => {
    for (const handlerAclOnly of [false, true]) {
      const { h, move } = vault(folder, handlerAclOnly);
      expect(refusal(await move(from, to, true))).toBe("acl_denied");
      // Without the dispatch check, a real move refuses its batch on a source the caller cannot read.
      const batchRefused = handlerAclOnly && from.startsWith(folder);
      const code = batchRefused ? "invalid_input" : "acl_denied";
      expect(refusal(await move(from, to, false))).toBe(code);
      expect(h.read(`${folder}/links.md`)).toBe(LINKS);
      expect(h.exists(from)).toBe(true);
      for (const p of ["out.md", "out.json", `${folder}/new.md`, `${folder}/b.md`])
        expect(h.exists(p)).toBe(false);
      h.cleanup();
    }
  });

  it.each([
    ["dir/a.md", "see [[moved]] and [[dir/b.txt]]\n"],
    ["dir/b.txt", "see [[dir/a]] and [[moved]]\n"],
  ])("keeps its links when %s moves", async (from, rewritten) => {
    const { h, move } = vault(folder);
    for (const dryRun of [true, false]) {
      const r = await move(from, "moved.md", dryRun);
      expect(refusal(r)).toBe("MOVED");
      // Nothing in the report may hint at the note that was left alone.
      expect(r.ok && r.data).toMatchObject({ total_backlinks_updated: 1 });
      for (const key of ["hidden_backlinks", "unreadable_skipped"])
        expect(r.ok && r.data).not.toHaveProperty(key);
    }
    expect(h.read("open.md")).toBe(rewritten);
    expect(h.read(`${folder}/links.md`)).toBe(LINKS);
  });

  it("is not opened by the reader a move uses for its sources", () => {
    const { h, acl } = vault(folder);
    const scan = new RewriteScan(new ImmutableRewriteSkips(acl, h.root, ["*"]));
    const reader = vi.fn(() => ({ raw: "text", hash: "hash", utf8: true }));
    const read = (rel: string) => scan.read(join(h.root, rel), rel, true, reader);
    expect(read(`${folder}/links.md`)).toBeNull();
    expect(reader).not.toHaveBeenCalled();
    expect(read("open.md")).toEqual({ raw: "text", hash: "hash", utf8: true });
  });
});
