// GH #1648: one confirmation of a bulk tool can cover hundreds of notes, so the prompt says how
// many notes and how many different values the human is approving.
import { afterEach, describe, expect, it } from "vitest";
import { describeConfirmationScope } from "../src/mcp/confirm-scope";
import { buildConfirmElicitationParams } from "../src/mcp/elicit-form";
import { formatErrorDetail } from "../src/mcp/error-rendering";
import { buildBulkTools } from "../src/tools/m6/bulk-tools";
import { type M6Vault, makeM6Vault } from "./m6-helpers";

describe("describeConfirmationScope", () => {
  it.each([
    [{ notes: 274, distinct_values: 53 }, "274 notes, 53 distinct values"],
    [{ notes: 1, distinct_values: 1 }, "1 note, 1 distinct value"],
    [{ notes: 12 }, "12 notes"],
  ])("renders %j", (scope, text) => {
    expect(describeConfirmationScope(scope)).toBe(text);
  });

  it.each([
    [undefined],
    ["274 notes"],
    [{ notes: "274" }],
    [{ notes: -1 }],
    [{ notes: 1.5 }],
    [{ distinct_values: 3 }],
  ])("drops a malformed scope %j", (scope) => {
    expect(describeConfirmationScope(scope)).toBeUndefined();
  });

  it("drops a malformed distinct count but keeps the note count", () => {
    expect(describeConfirmationScope({ notes: 3, distinct_values: "many\nlines" })).toBe("3 notes");
  });
});

describe("confirmation prompt", () => {
  const scope = { notes: 274, distinct_values: 53 };

  it("shows the scope in the form message", () => {
    const params = buildConfirmElicitationParams(
      "bulk_set_property",
      undefined,
      "v1",
      undefined,
      undefined,
      undefined,
      scope,
    );
    expect(params.message).toContain("(covers: 274 notes, 53 distinct values)");
  });

  it("leaves the form message as it was when a tool reports no scope", () => {
    expect(buildConfirmElicitationParams("delete_note", "a.md", "v1").message).not.toContain(
      "covers:",
    );
  });

  it("shows the scope in the text instruction", () => {
    const detail = formatErrorDetail({
      code: "elicit_required",
      message: "human confirmation required",
      retryable: false,
      details: { args_hash: "abc123", tool: "bulk_set_property", vault: "v1", scope },
    });
    expect(detail).toContain(
      "Ask the user now whether to allow bulk_set_property (274 notes, 53 distinct values).",
    );
  });
});

describe("bulk tools report what a confirmation covers", () => {
  let v: M6Vault | undefined;
  afterEach(() => v?.cleanup());

  const scopeOf = async (tool: string, input: Record<string, unknown>): Promise<unknown> => {
    v = makeM6Vault({
      files: { "a.md": "A", "b.md": "B", "c.md": "C" },
      register: (r, d) => {
        for (const t of buildBulkTools(d)) r.register(t);
      },
    });
    const r = await v.call(tool, { vault: "test", ...input });
    if (r.ok) throw new Error("expected the approval gate to refuse");
    expect(r.error.code).toBe("elicit_required");
    return r.error.details?.scope;
  };

  it("bulk_set_property with items counts notes and distinct values", async () => {
    const items = [
      { path: "a.md", value: "x" },
      { path: "b.md", value: "x" },
      { path: "c.md", value: "y" },
    ];
    expect(await scopeOf("bulk_set_property", { key: "k", items })).toEqual({
      notes: 3,
      distinct_values: 2,
    });
  });

  it("bulk_set_property with paths has one distinct value", async () => {
    expect(
      await scopeOf("bulk_set_property", { key: "k", paths: ["a.md", "b.md"], value: 1 }),
    ).toEqual({ notes: 2, distinct_values: 1 });
  });

  it("bulk_create_notes and bulk_move_notes count their notes", async () => {
    expect(await scopeOf("bulk_create_notes", { items: [{ path: "n.md", content: "N" }] })).toEqual(
      { notes: 1 },
    );
    expect(
      await scopeOf("bulk_move_notes", {
        moves: [{ from: "a.md", to: "x/a.md" }],
        dry_run: false,
      }),
    ).toEqual({ notes: 1 });
  });
});
