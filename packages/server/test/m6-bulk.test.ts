// M6 Domain 25 bulk tools through real dispatch (THE-182). Proves the bulk HITL
// floor (elicit_required without a token), read-only ACL denial, the token-bucket
// throttle, the per-item partial-failure report, and the bulk_move dry_run/real +
// all-or-nothing backlink rewrite. The RateLimiter clock is pinned via ctx.now so
// the throttle assertions are deterministic.
import { tmpdir } from "node:os";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import { RateLimiter } from "../src/throttle";
import { buildBulkTools } from "../src/tools/m6/bulk-tools";
import { type M6Vault, makeM6Vault } from "./m6-helpers";

const register = (
  r: import("../src/mcp/registry").ToolRegistry,
  d: import("../src/tools/m6/shared").M6Deps,
) => {
  for (const t of buildBulkTools(d)) r.register(t);
};

function data<T = Record<string, unknown>>(r: ToolResult): T {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.data as T;
}
function errOf(r: ToolResult): { code: string; details?: Record<string, unknown> } {
  if (r.ok) throw new Error("expected error, got ok");
  return r.error;
}

let v: M6Vault | undefined;
afterEach(() => v?.cleanup());

describe("bulk_create_notes", () => {
  it("redacts untyped filesystem errors like write_note", async () => {
    v = makeM6Vault({ register, handlerAclOnly: true });
    const path = `${"n".repeat(300)}.md`;
    const single = await v.call("write_note", { vault: "test", path, content: "x" });
    const bulk = data<{ results: { error: { code: string; message: string } }[] }>(
      await v.callConfirmed("bulk_create_notes", {
        vault: "test",
        items: [{ path, content: "x" }],
      }),
    );
    if (single.ok) throw new Error("expected write failure");
    const error = bulk.results[0]?.error;
    expect(error?.message).not.toContain(v.root);
    expect(error?.message).not.toContain(tmpdir());
    expect(error?.code).toBe("internal_error");
    expect(error?.message).toBe(single.error.message);
  });

  it("creates a batch and reports per-item results (HITL-confirmed)", async () => {
    v = makeM6Vault({ register });
    const out = data<{
      processed: number;
      succeeded: number;
      failed: number;
      results: { ok: boolean; mode_used?: string }[];
    }>(
      await v.callConfirmed("bulk_create_notes", {
        vault: "test",
        items: [
          { path: "a.md", content: "A" },
          { path: "b.md", content: "B", frontmatter: { tag: "x" } },
        ],
      }),
    );
    expect(out).toMatchObject({ processed: 2, succeeded: 2, failed: 0 });
    expect(out.results[0]?.mode_used).toBe("create");
    expect(v.read("a.md")).toBe("A");
    expect(v.read("b.md")).toContain("tag: x");
  });

  it("is best-effort: a create-conflict fails just that item", async () => {
    v = makeM6Vault({ files: { "b.md": "existing" }, register });
    const out = data<{
      succeeded: number;
      failed: number;
      results: { ok: boolean; error?: { code: string } }[];
    }>(
      await v.callConfirmed("bulk_create_notes", {
        vault: "test",
        items: [
          { path: "a.md", content: "A" },
          { path: "b.md", content: "B" }, // create on existing -> note_exists
          { path: "c.md", content: "C" },
        ],
      }),
    );
    expect(out.succeeded).toBe(2);
    expect(out.failed).toBe(1);
    expect(out.results[1]).toMatchObject({ ok: false });
    expect(out.results[1]?.error?.code).toBe("note_exists");
  });

  it("a create-conflict names the mode values, not a nonexistent overwrite flag", async () => {
    v = makeM6Vault({ files: { "b.md": "existing" }, register });
    const out = data<{ results: { ok: boolean; error?: { message?: string } }[] }>(
      await v.callConfirmed("bulk_create_notes", {
        vault: "test",
        items: [{ path: "b.md", content: "B" }],
      }),
    );
    const m = out.results[0]?.error?.message ?? "";
    expect(m).not.toContain("use overwrite or upsert");
    expect(m).toContain('mode: "overwrite"');
    expect(m).toContain('mode: "upsert"');
  });

  it("stops at the first error when stop_on_first_error is set (sequential)", async () => {
    v = makeM6Vault({ files: { "b.md": "x" }, register });
    const out = data<{ processed: number; succeeded: number; failed: number }>(
      await v.callConfirmed("bulk_create_notes", {
        vault: "test",
        max_concurrent: 1,
        stop_on_first_error: true,
        items: [
          { path: "a.md", content: "A" },
          { path: "b.md", content: "B" }, // fails
          { path: "c.md", content: "C" }, // never attempted
        ],
      }),
    );
    expect(out.processed).toBe(2);
    expect(out.failed).toBe(1);
    expect(v.exists("c.md")).toBe(false);
  });

  it("requires a HITL elicit token (bulk floor) — no token -> elicit_required", async () => {
    v = makeM6Vault({ register });
    const r = await v.call("bulk_create_notes", {
      vault: "test",
      items: [{ path: "a.md", content: "A" }],
    });
    expect(errOf(r).code).toBe("elicit_required");
    expect(v.exists("a.md")).toBe(false);
  });

  it("is denied under a read-only ACL (bulk is mutating)", async () => {
    v = makeM6Vault({ acl: { readOnly: true }, register });
    const r = await v.callConfirmed("bulk_create_notes", {
      vault: "test",
      items: [{ path: "a.md", content: "A" }],
    });
    expect(errOf(r).code).toBe("forbidden");
    expect(v.exists("a.md")).toBe(false);
  });
});

describe("bulk_set_property", () => {
  it("sets a property across notes and reports prev_value", async () => {
    v = makeM6Vault({
      files: { "a.md": "---\nstatus: draft\n---\nA", "b.md": "B" },
      register,
    });
    const out = data<{ succeeded: number; results: { path: string; prev_value: unknown }[] }>(
      await v.callConfirmed("bulk_set_property", {
        vault: "test",
        paths: ["a.md", "b.md"],
        key: "status",
        value: "published",
      }),
    );
    expect(out.succeeded).toBe(2);
    expect(out.results.find((r) => r.path === "a.md")?.prev_value).toBe("draft");
    expect(out.results.find((r) => r.path === "b.md")?.prev_value).toBe(null);
    expect(v.read("a.md")).toContain("status: published");
    expect(v.read("b.md")).toContain("status: published");
  });

  // THE-1043: bulk_set_property is the second round-trip serializeNote caller — the line-list
  // emitter keeps a note's standalone comments when it rewrites one key.
  it("keeps a note's standalone comments and blank lines", async () => {
    v = makeM6Vault({
      files: { "a.md": "---\n# lead\nstatus: draft\n\n# keep\nb: 2\n---\nA" },
      register,
    });
    const out = data<{ succeeded: number }>(
      await v.callConfirmed("bulk_set_property", {
        vault: "test",
        paths: ["a.md"],
        key: "status",
        value: "published",
      }),
    );
    expect(out.succeeded).toBe(1);
    expect(v.read("a.md")).toBe("---\n# lead\nstatus: published\n\n# keep\nb: 2\n---\nA");
  });

  it("reports note_not_found for a missing path (best-effort)", async () => {
    v = makeM6Vault({ files: { "a.md": "A" }, register });
    const out = data<{ failed: number; results: { ok: boolean; error?: { code: string } }[] }>(
      await v.callConfirmed("bulk_set_property", {
        vault: "test",
        paths: ["a.md", "missing.md"],
        key: "k",
        value: 1,
      }),
    );
    expect(out.failed).toBe(1);
    expect(out.results.find((r) => !r.ok)?.error?.code).toBe("note_not_found");
  });

  // GH #1648: a backfill whose value differs per note is one confirmed call, not one per value.
  it("sets a different value on each note from `items`", async () => {
    v = makeM6Vault({
      files: { "a.md": "---\narea: old\n---\nA", "b.md": "B", "c.md": "C" },
      register,
    });
    const out = data<{ succeeded: number; results: { path: string; prev_value: unknown }[] }>(
      await v.callConfirmed("bulk_set_property", {
        vault: "test",
        key: "area",
        items: [
          { path: "a.md", value: "alpha" },
          { path: "b.md", value: 7 },
          { path: "c.md", value: null },
        ],
      }),
    );
    expect(out.succeeded).toBe(3);
    expect(out.results.map((r) => r.path)).toEqual(["a.md", "b.md", "c.md"]);
    expect(out.results[0]?.prev_value).toBe("old");
    expect(v.read("a.md")).toContain("area: alpha");
    expect(v.read("b.md")).toContain("area: 7");
    expect(v.read("c.md")).toMatch(/area:( null)?\n/);
  });

  it.each([
    ["both `paths` and `items`", { paths: ["a.md"], items: [{ path: "a.md", value: 2 }] }],
    ["`items` with a shared `value`", { value: 1, items: [{ path: "a.md", value: 2 }] }],
    ["neither `paths` nor `items`", { value: 1 }],
    ["`paths` without a `value`", { paths: ["a.md"] }],
    [
      "two spellings of one note in `items`",
      {
        items: [
          { path: "a.md", value: 1 },
          { path: "./a.md", value: 2 },
        ],
      },
    ],
    [
      "the same path twice in `items`",
      {
        items: [
          { path: "a.md", value: 1 },
          { path: "a.md", value: 2 },
        ],
      },
    ],
  ])("refuses %s and writes nothing", async (_name, shape) => {
    v = makeM6Vault({ files: { "a.md": "A" }, register });
    const r = await v.callConfirmed("bulk_set_property", { vault: "test", key: "k", ...shape });
    expect(errOf(r).code).toBe("validation_error");
    expect(v.read("a.md")).toBe("A");
  });

  it("applies the folder ACL to every path in `items`", async () => {
    v = makeM6Vault({
      files: { "open.md": "O", "locked/a.md": "L" },
      acl: { rules: [{ glob: "locked/**", scopes: ["admin:locked"] }] },
      register,
    });
    const r = await v.callConfirmed(
      "bulk_set_property",
      {
        vault: "test",
        key: "k",
        items: [
          { path: "open.md", value: 1 },
          { path: "locked/a.md", value: 2 },
        ],
      },
      { grantedScopes: new Set(["read:notes", "write:notes", "bulk:notes"]) },
    );
    expect(errOf(r).code).toBe("acl_denied");
    expect(v.read("locked/a.md")).toBe("L");
    expect(v.read("open.md")).toBe("O");
  });
});

describe("bulk throttle (token bucket)", () => {
  it("enforces the bulk tier: burst of 3 then throttled with G2.4 detail", async () => {
    v = makeM6Vault({
      files: { "a.md": "A" },
      rateLimiter: new RateLimiter(),
      now: () => 0, // pin the clock so refill never happens mid-test
      register,
    });
    const input = { vault: "test", paths: ["a.md"], key: "k", value: 1 };
    for (let i = 0; i < 3; i++) {
      expect((await v.callConfirmed("bulk_set_property", input)).ok).toBe(true);
    }
    const r = await v.callConfirmed("bulk_set_property", input);
    const e = errOf(r);
    expect(e.code).toBe("throttled");
    expect(e.details).toMatchObject({
      scope_class: "bulk",
      retry_after_seconds: 6,
      current_rate: 10,
    });
  });
});

describe("bulk_move_notes", () => {
  it("dry_run (default) previews backlink rewrites without touching disk", async () => {
    v = makeM6Vault({ files: { "A.md": "# A", "B.md": "see [[A]]" }, register });
    const out = data<{
      dry_run: boolean;
      total_backlinks_updated: number;
      results: { ok: boolean; backlinks_updated?: number }[];
    }>(
      await v.callConfirmed("bulk_move_notes", {
        vault: "test",
        moves: [{ from: "A.md", to: "C.md" }],
      }),
    );
    expect(out.dry_run).toBe(true);
    expect(out.total_backlinks_updated).toBe(1); // [[A]] -> [[C]] would change
    expect(out.results[0]?.backlinks_updated).toBe(1);
    expect(v.exists("A.md")).toBe(true); // not moved
    expect(v.exists("C.md")).toBe(false);
    expect(v.read("B.md")).toBe("see [[A]]"); // untouched
  });

  it("real move relocates files and rewrites backlinks (all-or-nothing)", async () => {
    v = makeM6Vault({ files: { "A.md": "# A", "B.md": "see [[A]]" }, register });
    const out = data<{
      dry_run: boolean;
      total_backlinks_updated: number;
      results: { ok: boolean }[];
    }>(
      await v.callConfirmed("bulk_move_notes", {
        vault: "test",
        dry_run: false,
        moves: [{ from: "A.md", to: "C.md" }],
      }),
    );
    expect(out.dry_run).toBe(false);
    expect(out.results[0]?.ok).toBe(true);
    expect(out.total_backlinks_updated).toBe(1);
    expect(v.exists("A.md")).toBe(false);
    expect(v.exists("C.md")).toBe(true);
    expect(v.read("B.md")).toBe("see [[C]]"); // rewritten
  });

  it("reports per-move errors (missing source) without aborting valid moves", async () => {
    v = makeM6Vault({ files: { "A.md": "# A" }, register });
    const out = data<{ results: { from: string; ok: boolean; error?: { code: string } }[] }>(
      await v.callConfirmed("bulk_move_notes", {
        vault: "test",
        dry_run: false,
        moves: [
          { from: "A.md", to: "C.md" },
          { from: "ghost.md", to: "x.md" },
        ],
      }),
    );
    expect(out.results.find((r) => r.from === "A.md")?.ok).toBe(true);
    const bad = out.results.find((r) => r.from === "ghost.md");
    expect(bad?.ok).toBe(false);
    expect(bad?.error?.code).toBe("note_not_found");
    expect(v.exists("C.md")).toBe(true);
  });

  it("refuses an existing destination by default (overwrite off)", async () => {
    v = makeM6Vault({ files: { "A.md": "AA", "C.md": "CC" }, register });
    const out = data<{ results: { ok: boolean; error?: { code: string } }[] }>(
      await v.callConfirmed("bulk_move_notes", {
        vault: "test",
        dry_run: false,
        moves: [{ from: "A.md", to: "C.md" }],
      }),
    );
    expect(out.results[0]?.ok).toBe(false);
    expect(out.results[0]?.error?.code).toBe("note_exists");
    expect(v.read("C.md")).toBe("CC");
    expect(v.exists("A.md")).toBe(true);
  });

  it("overwrite:true clobbers and soft-deletes the destination", async () => {
    v = makeM6Vault({ files: { "A.md": "AA", "C.md": "CC" }, register });
    const out = data<{ results: { ok: boolean }[] }>(
      await v.callConfirmed("bulk_move_notes", {
        vault: "test",
        dry_run: false,
        overwrite: true,
        moves: [{ from: "A.md", to: "C.md" }],
      }),
    );
    expect(out.results[0]?.ok).toBe(true);
    expect(v.read("C.md")).toBe("AA");
    expect(v.exists("A.md")).toBe(false);
    expect(v.read(".trash/C.md")).toBe("CC");
  });

  it("refuses a folder destination instead of trashing it (review #4)", async () => {
    v = makeM6Vault({ files: { "A.md": "AA", "Docs/keep.md": "K" }, register });
    const out = data<{ results: { ok: boolean; error?: { code: string } }[] }>(
      await v.callConfirmed("bulk_move_notes", {
        vault: "test",
        dry_run: false,
        overwrite: true,
        moves: [{ from: "A.md", to: "Docs" }],
      }),
    );
    expect(out.results[0]?.ok).toBe(false);
    expect(out.results[0]?.error?.code).toBe("invalid_input");
    expect(v.exists("Docs/keep.md")).toBe(true);
    expect(v.exists("A.md")).toBe(true);
  });

  it("dry_run with overwrite:true and an existing dest does not touch disk", async () => {
    v = makeM6Vault({ files: { "A.md": "AA", "C.md": "CC" }, register });
    const out = data<{ dry_run: boolean; results: { ok: boolean }[] }>(
      await v.callConfirmed("bulk_move_notes", {
        vault: "test",
        overwrite: true,
        moves: [{ from: "A.md", to: "C.md" }],
      }),
    );
    expect(out.dry_run).toBe(true);
    expect(out.results[0]?.ok).toBe(true);
    expect(v.read("C.md")).toBe("CC");
    expect(v.exists("A.md")).toBe(true);
    expect(v.exists(".trash/C.md")).toBe(false);
  });
});
