// bulk_move_notes plans over the vault's `.md` walk, which skips other extensions and
// dot-folders. A source outside that walk passed validation, never entered the plan, and its row
// still said `ok: true` with the file left in place. move_note moves the same files, so bulk does
// too; a row may say `ok` only for a file the plan moves.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issueElicitToken } from "../src/elicit";
import { argsHash } from "../src/hash";
import * as bulkMovePlan from "../src/tools/m6/bulk-move-plan";
import {
  assertPlanMovesRows,
  type PlannedMove,
  plannedSource,
} from "../src/tools/m6/bulk-move-plan";
import { buildBulkTools } from "../src/tools/m6/bulk-tools";
import { nativeVaultIo } from "../src/vault/notes-io";
import * as writeBatch from "../src/vault/write-batch";
import { makeTestVault, type TestVault } from "./m1-helpers";
import { type M6Vault, makeM6Vault } from "./m6-helpers";
import { makeTempDir, rmTemp } from "./tmp";

interface Row {
  from: string;
  to: string;
  ok: boolean;
  backlinks_updated?: number;
  error?: { code: string; message: string };
}

let v: M6Vault | TestVault | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  v?.cleanup();
  v = undefined;
});

/** Whether the test volume treats names differing only by case as one file. */
const FOLDS_CASE = ((): boolean => {
  const dir = makeTempDir("obtc-case-probe-");
  try {
    writeFileSync(join(dir, "probe.md"), "");
    return existsSync(join(dir, "PROBE.md"));
  } finally {
    rmTemp(dir);
  }
})();

function vault(files: Record<string, string>): M6Vault {
  const h = makeM6Vault({
    files,
    register: (registry, deps) => {
      for (const t of buildBulkTools(deps)) registry.register(t);
    },
  });
  v = h;
  return h;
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

  it("repoints links both ways between a moved note and a file moved to a note", async () => {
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

  it.each(["c2.canvas", "c2.md"])("keeps the text of a canvas moved to %s", async (to) => {
    const canvas = '{"nodes":[{"text":"[[dir/a]]"}]}';
    const h = vault({ "dir/a.md": "x\n", "dir/c.canvas": canvas });
    await bothRuns(h, [
      { from: "dir/a.md", to: "a2.md" },
      { from: "dir/c.canvas", to },
    ]);
    expect(h.read(to)).toBe(canvas);
  });

  it("leaves a link to a file of the same name that stays", async () => {
    const h = vault({
      "logo.svg": "root",
      "assets/logo.svg": "moved",
      "link.md": "[[logo.svg]] [[assets/logo.svg]]\n",
    });
    const { dry, real } = await bothRuns(h, [{ from: "assets/logo.svg", to: "img/new.svg" }]);
    expect(dry).toEqual(real);
    expect(real[0]).toMatchObject({ ok: true, backlinks_updated: 1 });
    expect(h.read("link.md")).toBe("[[logo.svg]] [[new.svg]]\n");
  });

  it("links by path when the destination shares its name with a file that stays", async () => {
    const h = vault({ "logo.svg": "root", "assets/x.svg": "moved", "link.md": "[[x.svg]]\n" });
    await bothRuns(h, [{ from: "assets/x.svg", to: "img/logo.svg" }]);
    expect(h.read("link.md")).toBe("[[img/logo.svg]]\n");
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

// Where names differing only by case are one file, a row must not treat them as two.
describe.runIf(FOLDS_CASE)("bulk_move_notes on a disk that folds case", () => {
  const A = { "a.md": "A\n", "b.md": "B\n" };
  const trashed = (h: M6Vault) => h.exists(".trash");

  it.each(["dir/a.md", "Dir/A.md"])("refuses to rename %s by case alone", async (from) => {
    const h = vault({ "dir/a.md": "A\n" });
    const { dry, real } = await bothRuns(h, [{ from, to: "dir/A.md" }], { overwrite: true });
    expect(dry).toEqual(real);
    expect(real[0]).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(readdirSync(join(h.root, "dir"))).toEqual(["a.md"]);
    expect(trashed(h)).toBe(false);
  });

  it("refuses a chain through another spelling of a source", async () => {
    const h = vault(A);
    const { dry, real } = await bothRuns(
      h,
      [
        { from: "a.md", to: "B.md" },
        { from: "b.md", to: "c.md" },
      ],
      { overwrite: true },
    );
    expect(dry).toEqual(real);
    expect(real.map((r) => r.ok)).toEqual([false, false]);
    expect([h.read("a.md"), h.read("b.md"), trashed(h)]).toEqual(["A\n", "B\n", false]);
  });

  it("refuses the second of two new destinations that are one file", async () => {
    const h = vault(A);
    const { dry, real } = await bothRuns(h, [
      { from: "a.md", to: "new.md" },
      { from: "b.md", to: "NEW.md" },
    ]);
    expect(dry).toEqual(real);
    expect(real.map((r) => r.ok)).toEqual([true, false]);
    expect([h.read("new.md"), h.read("b.md")]).toEqual(["A\n", "B\n"]);
  });

  it("does not count links in a destination it overwrites under another spelling", async () => {
    const h = vault({ "a.md": "A\n", "x/b.md": "[[a]]\n" });
    const { dry, real } = await bothRuns(h, [{ from: "a.md", to: "x/B.md" }], { overwrite: true });
    expect(dry).toEqual(real);
    expect(real[0]).toMatchObject({ ok: true, backlinks_updated: 0 });
    expect(h.read("x/B.md")).toBe("A\n");
  });
});

describe.runIf(!FOLDS_CASE)("bulk_move_notes on a disk that tells case apart", () => {
  it("moves two notes to names differing only by case", async () => {
    const h = vault({ "a.md": "A\n", "b.md": "B\n" });
    const { dry, real } = await bothRuns(h, [
      { from: "a.md", to: "new.md" },
      { from: "b.md", to: "NEW.md" },
    ]);
    expect(dry).toEqual(real);
    expect([h.read("new.md"), h.read("NEW.md")]).toEqual(["A\n", "B\n"]);
  });

  it("refuses a symlink to a note whose name differs only by case", async () => {
    const h = vault({ "dir/a.md": "A\n" });
    symlinkSync(join(h.root, "dir/a.md"), join(h.root, "dir/A.md"));
    const move = { vault: h.id, moves: [{ from: "dir/A.md", to: "m.md" }], dry_run: false };
    const r = await h.callConfirmed("bulk_move_notes", move);
    if (r.ok) expect(rowsOf(r)[0]?.ok).toBe(false);
    expect(h.read("dir/a.md")).toBe("A\n");
    expect(h.exists("m.md")).toBe(false);
  });
});

/** Sets whether one empty Windows folder tells case apart (a folder made in it later inherits that),
 *  and says whether it took: fsutil exits 0 even when it refuses. */
function tellCaseApart(dir: string, on: boolean): boolean {
  const setting = on ? "enable" : "disable";
  try {
    execFileSync("fsutil.exe", ["file", "setCaseSensitiveInfo", dir, setting], {
      stdio: "ignore",
    });
  } catch {
    return false;
  }
  writeFileSync(join(dir, "keep.md"), "");
  return existsSync(join(dir, "KEEP.md")) !== on;
}

function canSetCasePerFolder(): boolean {
  const dir = makeTempDir("obtc-case-folder-");
  try {
    return tellCaseApart(dir, true);
  } finally {
    rmTemp(dir);
  }
}

const CASE_PER_FOLDER = process.platform === "win32" && canSetCasePerFolder();

describe.runIf(CASE_PER_FOLDER)("bulk_move_notes where folders differ on case", () => {
  /** Moves two notes to `to` under names differing only by case; `prepare` sets the folders up. */
  async function moveBoth(to: string, prepare: (root: string) => void) {
    const h = vault({});
    prepare(h.root);
    writeFileSync(join(h.root, "a.md"), "A\n");
    writeFileSync(join(h.root, "b.md"), "B\n");
    const { dry, real } = await bothRuns(h, [
      { from: "a.md", to: `${to}/new.md` },
      { from: "b.md", to: `${to}/NEW.md` },
    ]);
    expect(dry).toEqual(real);
    expect(h.read(`${to}/new.md`)).toBe("A\n");
    return { h, ok: real.map((r) => r.ok) };
  }

  it.each(["dir", "dir/sub"])("moves both notes into %s, which tells case apart", async (to) => {
    const { h, ok } = await moveBoth(to, (root) => {
      mkdirSync(join(root, "dir"));
      expect(tellCaseApart(join(root, "dir"), true)).toBe(true);
    });
    expect(ok).toEqual([true, true]);
    expect(h.read(`${to}/NEW.md`)).toBe("B\n");
  });

  it("refuses the second note into a folder that folds case under one that does not", async () => {
    const { h, ok } = await moveBoth("dir", (root) => {
      expect(tellCaseApart(root, true)).toBe(true);
      mkdirSync(join(root, "dir"));
      expect(tellCaseApart(join(root, "dir"), false)).toBe(true);
    });
    expect(ok).toEqual([true, false]);
    expect(h.read("b.md")).toBe("B\n");
  });

  it("refuses the second note into an empty folder, whose rule cannot be read", async () => {
    const { h, ok } = await moveBoth("dir", (root) => {
      mkdirSync(join(root, "dir"));
      expect(tellCaseApart(join(root, "dir"), true)).toBe(true);
      rmSync(join(root, "dir/keep.md"));
    });
    expect(ok).toEqual([true, false]);
    expect(h.read("b.md")).toBe("B\n");
  });
});

// Only the native reader opens a path through a configured symlinked folder.
describe.runIf(process.platform !== "win32" && nativeVaultIo)(
  "bulk_move_notes through a configured folder alias",
  () => {
    function pinned(): TestVault {
      const h = makeTestVault({
        files: { "pages/a.md": "A\n", "link.md": "[[pages/a]]\n" },
        wikiFolder: "wiki",
        setup: (root) => symlinkSync(join(root, "pages"), join(root, "wiki")),
        registerTools: (registry, vaultRegistry) => {
          const deps = { vaultRegistry, throttle: { maxConcurrentWritesPerVault: 4 } };
          for (const t of buildBulkTools(deps as never)) registry.register(t);
        },
      });
      v = h;
      return h;
    }
    async function move(h: TestVault, moves: { from: string; to: string }[]): Promise<Row[]> {
      const input = { vault: h.id, moves, dry_run: false };
      const elicitToken = issueElicitToken(h.db, {
        vaultId: h.id,
        toolName: "bulk_move_notes",
        argsHash: argsHash("bulk_move_notes", input),
        caller: h.ctx().caller,
      });
      return rowsOf(
        await h.call("bulk_move_notes", input, { grantedScopes: new Set(["*"]), elicitToken }),
      );
    }

    it("repoints links that use the folder's real name", async () => {
      const h = pinned();
      expect((await move(h, [{ from: "wiki/a.md", to: "m.md" }]))[0]?.ok).toBe(true);
      expect(h.read("link.md")).toBe("[[m]]\n");
      expect(h.exists("pages/a.md")).toBe(false);
    });

    it("refuses two rows that name one note by both names", async () => {
      const h = pinned();
      const rows = await move(h, [
        { from: "wiki/a.md", to: "m.md" },
        { from: "pages/a.md", to: "n.md" },
      ]);
      expect(rows.map((r) => r.ok)).toEqual([false, false]);
      expect(h.read("pages/a.md")).toBe("A\n");
    });
  },
);

describe("plannedSource", () => {
  it("fails on a source it cannot read, instead of leaving it to the plan", () => {
    const h = vault({ "a.txt": "x" });
    linkSync(join(h.root, "a.txt"), join(h.root, "b.txt"));
    expect(() => plannedSource(h.root, "a.txt", "c.txt")).toThrow(/hard-linked/);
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

// Another process swaps the source for bytes that are not text while the move is under way. Decoded,
// each invalid byte reads as U+FFFD, which is also what the original holds: only its bytes differ.
describe("bulk_move_notes and a source replaced by one that is not UTF-8 text", () => {
  const SWAPPED = Buffer.from([0x78, 0xff, 0x0a]);
  const realPlan = bulkMovePlan.planMoves;
  const realBatch = writeBatch.applyWriteBatch;

  it.each([
    [
      "before it is planned",
      (swap: () => void) =>
        vi.spyOn(bulkMovePlan, "planMoves").mockImplementationOnce((args) => {
          swap();
          return realPlan(args);
        }),
    ],
    [
      "between the plan and the commit",
      (swap: () => void) =>
        vi.spyOn(writeBatch, "applyWriteBatch").mockImplementationOnce((writes, hooks) => {
          swap();
          realBatch(writes, hooks);
        }),
    ],
    [
      "after the last re-check",
      (swap: () => void) =>
        vi.spyOn(writeBatch, "applyWriteBatch").mockImplementationOnce((writes, hooks) =>
          realBatch(writes, {
            ...hooks,
            beforeCommit: () => {
              hooks?.beforeCommit?.();
              swap();
            },
          }),
        ),
    ],
  ])("%s: keeps the source and moves nothing", async (_when, arrange) => {
    const h = vault({ "a.txt": "x\ufffd\n", "b.md": "[[a.txt]]\n" });
    const spy = arrange(() => writeFileSync(join(h.root, "a.txt"), SWAPPED));
    const moves = [
      { from: "a.txt", to: "a2.txt" },
      { from: "b.md", to: "b2.md" },
    ];
    const r = await h.callConfirmed("bulk_move_notes", { vault: h.id, moves, dry_run: false });
    expect(spy).toHaveBeenCalled();
    expect(readFileSync(join(h.root, "a.txt"))).toEqual(SWAPPED);
    expect(h.exists("a2.txt")).toBe(false);
    expect(r.ok ? "ok" : r.error.code).toBe("invalid_input");
    expect([h.read("b.md"), h.exists("b2.md")]).toEqual(["[[a.txt]]\n", false]);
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
