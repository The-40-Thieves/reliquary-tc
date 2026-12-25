// bulk_move_notes plans over the vault's `.md` walk, which skips other extensions and
// dot-folders. A source outside that walk passed validation, never entered the plan, and its row
// still said `ok: true` with the file left in place. move_note moves the same files, so bulk does
// too; a row may say `ok` only for a file the plan moves.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import { assertPlanMovesRows, type PlannedMove } from "../src/tools/m6/bulk-move-plan";
import { buildBulkTools } from "../src/tools/m6/bulk-tools";
import { type M6Vault, makeM6Vault } from "./m6-helpers";

interface Row {
  from: string;
  to: string;
  ok: boolean;
  backlinks_updated?: number;
  error?: { code: string; message: string };
}

let v: M6Vault | undefined;
afterEach(() => v?.cleanup());

function vault(files: Record<string, string>): M6Vault {
  v = makeM6Vault({
    files,
    register: (registry, deps) => {
      for (const t of buildBulkTools(deps)) registry.register(t);
    },
  });
  return v;
}

function rowsOf(r: ToolResult): Row[] {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return (r.data as { results: Row[] }).results;
}

/** The dry run's rows, then the real run's, for one batch. */
async function bothRuns(
  h: M6Vault,
  moves: { from: string; to: string }[],
  extra: Record<string, unknown> = {},
): Promise<{ dry: Row[]; real: Row[] }> {
  const input = { vault: h.id, moves, ...extra };
  const dry = rowsOf(await h.callConfirmed("bulk_move_notes", { ...input, dry_run: true }));
  const real = rowsOf(await h.callConfirmed("bulk_move_notes", { ...input, dry_run: false }));
  return { dry, real };
}

describe("bulk_move_notes moves a source the .md walk does not list", () => {
  it.each([
    ["dir/a.txt", "moved.md"],
    ["dir/a.canvas", "moved.canvas"],
    [".hidden/a.md", "moved.md"],
  ])("%s", async (from, to) => {
    const h = vault({ [from]: "body\n", "link.md": `see [[${from}]]\n` });
    const { dry, real } = await bothRuns(h, [{ from, to }]);
    expect(real).toEqual([{ from, to, ok: true, backlinks_updated: 1 }]);
    expect(dry).toEqual(real);
    expect(h.exists(from)).toBe(false);
    expect(h.read(to)).toBe("body\n");
    expect(h.read("link.md")).toBe(`see [[${to.replace(/\.md$/, "")}]]\n`);
  });

  it("moves it beside a listed note, repointing links between the two", async () => {
    const h = vault({ "dir/a.md": "to [[dir/b.txt]]\n", "dir/b.txt": "to [[dir/a]]\n" });
    const { dry, real } = await bothRuns(h, [
      { from: "dir/a.md", to: "a2.md" },
      { from: "dir/b.txt", to: "b2.md" },
    ]);
    expect(real.map((r) => r.ok)).toEqual([true, true]);
    expect(dry).toEqual(real);
    expect(h.read("a2.md")).toBe("to [[b2]]\n");
    expect(h.read("b2.md")).toBe("to [[a2]]\n");
  });

  it("does not rewrite link-shaped text inside a moved canvas", async () => {
    const canvas = '{"nodes":[{"text":"[[dir/a]]"}]}';
    const h = vault({ "dir/a.md": "x\n", "dir/c.canvas": canvas });
    await bothRuns(h, [
      { from: "dir/a.md", to: "a2.md" },
      { from: "dir/c.canvas", to: "c2.canvas" },
    ]);
    expect(h.read("c2.canvas")).toBe(canvas);
  });

  it("leaves a bare link on the visible note when a hidden note shares its name", async () => {
    const h = vault({ ".h/a.md": "x\n", "long/folder/a.md": "y\n", "link.md": "[[a]]\n" });
    const { real } = await bothRuns(h, [{ from: ".h/a.md", to: "b.md" }]);
    expect(real[0]).toMatchObject({ ok: true, backlinks_updated: 0 });
    expect(h.exists(".h/a.md")).toBe(false);
    expect(h.read("link.md")).toBe("[[a]]\n");
  });
});

describe("bulk_move_notes and a source spelled in another case", () => {
  it("moves the note and its backlinks, or reports it missing where case matters", async () => {
    const h = vault({ "dir/a.md": "body\n", "link.md": "[[dir/a]]\n" });
    const sameFile = existsSync(join(h.root, "Dir/A.md"));
    const { dry, real } = await bothRuns(h, [{ from: "Dir/A.md", to: "moved.md" }]);
    expect(dry).toEqual(real);
    expect(real[0]?.ok).toBe(sameFile);
    expect(h.exists("dir/a.md")).toBe(!sameFile);
    expect(h.exists("moved.md")).toBe(sameFile);
    expect(h.read("link.md")).toBe(sameFile ? "[[moved]]\n" : "[[dir/a]]\n");
  });

  it("refuses a move onto itself, even with overwrite", async () => {
    const h = vault({ "dir/a.md": "body\n" });
    const { dry, real } = await bothRuns(h, [{ from: "Dir/A.md", to: "dir/a.md" }], {
      overwrite: true,
    });
    expect(dry).toEqual(real);
    expect(real[0]?.ok).toBe(false);
    expect(h.read("dir/a.md")).toBe("body\n");
  });
});

describe("bulk_move_notes refuses a source that is not UTF-8 text", () => {
  // The move writes the source back as text, which would replace every invalid byte.
  it.each([true, false])("update_backlinks: %s", async (update_backlinks) => {
    const bytes = Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00]);
    const h = vault({ "dir/a.png": "", "dir/b.md": "b\n" });
    writeFileSync(join(h.root, "dir/a.png"), bytes);
    const { dry, real } = await bothRuns(
      h,
      [
        { from: "dir/a.png", to: "a.png" },
        { from: "dir/b.md", to: "b.md" },
      ],
      { update_backlinks },
    );
    expect(dry).toEqual(real);
    expect(real.map((r) => r.ok)).toEqual([false, true]);
    expect(real[0]?.error).toMatchObject({ code: "invalid_input" });
    expect(real[0]?.error?.message).toContain("move_attachment");
    expect(readFileSync(join(h.root, "dir/a.png"))).toEqual(bytes);
    expect(h.exists("a.png")).toBe(false);
    expect(h.read("b.md")).toBe("b\n");
  });
});

describe("assertPlanMovesRows", () => {
  const row = (fromRel: string, ok = true) => ({ from: fromRel, to: "x.md", fromRel, ok });
  const planned = (fromRel: string) => ({ fromRel }) as PlannedMove;

  it("refuses a plan that leaves out a row reported ok, naming no path", () => {
    const check = () => assertPlanMovesRows([row("a.md"), row("b.md")], [planned("a.md")]);
    expect(check).toThrow(/Nothing was moved/);
    expect(check).not.toThrow(/b\.md/);
  });

  it("accepts a plan that moves every ok row, whatever the failed rows say", () => {
    expect(() =>
      assertPlanMovesRows([row("a.md"), row("b.md", false)], [planned("a.md")]),
    ).not.toThrow();
  });
});
