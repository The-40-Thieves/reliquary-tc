// The read-before-edit rule of a conventions layer (`edits.require_prev_hash`): how the block is
// parsed, how it inherits, where get_conventions shows it, and that the lint_wiki sweep, which sees
// notes at rest and no call, has nothing to say about it.
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { parseConventionsLayer } from "../src/conventions/parse";
import { withVault } from "./conventions-helpers";
import { makeWikiHarness } from "./wiki-test-helpers";

const layer = (body: string): string => `---\nconventions:\n  version: 1\n${body}\n---\n`;
const edits = (body: string): string => layer(`  edits:\n${body}`);
const parse = (text: string) => parseConventionsLayer(text, "SCHEMA.md");

describe("parsing the edit rules", () => {
  it("reads the rule and one level for the group", () => {
    const { layer: parsed, warnings } = parse(
      edits("    require_prev_hash: true\n    severity: Block"),
    );
    expect(warnings).toEqual([]);
    expect(parsed).toMatchObject({ editPrevHash: true, editSeverity: { "*": "block" } });
  });

  it("reads a level named per rule", () => {
    const { layer: parsed, warnings } = parse(
      edits("    require_prev_hash: true\n    severity: { require_prev_hash: warn }"),
    );
    expect(warnings).toEqual([]);
    expect(parsed?.editSeverity).toEqual({ require_prev_hash: "warn" });
  });

  it("reports each bad value and still applies the rest of the layer", () => {
    const { layer: parsed, warnings } = parse(
      edits(
        "    require_prev_hash: sometimes\n    require_read: true\n    severity: loud\n" +
          "  frontmatter:\n    required: [type]",
      ),
    );
    expect(warnings).toEqual([
      "`conventions.edits.require_read` is not supported yet; ignored",
      "`conventions.edits.require_prev_hash` must be true or false; ignored",
      "`conventions.edits.severity` must be warn or block, or a map of require_prev_hash to one; dropped",
    ]);
    expect(parsed?.required).toEqual(["type"]);
    expect(parsed).not.toHaveProperty("editPrevHash");
    expect(parsed).not.toHaveProperty("editSeverity");
  });

  it("edits that is not a map is ignored with a warning", () => {
    const { layer: parsed, warnings } = parse(layer("  edits: [require_prev_hash]"));
    expect(warnings).toEqual(["`conventions.edits` must be a map; ignored"]);
    expect(parsed).not.toHaveProperty("editPrevHash");
  });

  it("false and null are the markers that turn an inherited rule off", () => {
    const off = parse(edits("    require_prev_hash: false\n    severity: null"));
    expect(off.warnings).toEqual([]);
    expect(off.layer).toMatchObject({ editPrevHash: false, editSeverity: { "*": null } });
    expect(parse(edits("    require_prev_hash: null")).layer?.editPrevHash).toBe(false);
  });
});

const TREE = {
  "SCHEMA.md": edits("    require_prev_hash: true\n    severity: block"),
  "Soft/SCHEMA.md": edits("    severity: { require_prev_hash: warn }"),
  "Free/SCHEMA.md": edits("    require_prev_hash: false\n    severity: null"),
};
const effectiveEdits = (r: ToolResult): unknown =>
  r.ok ? (r.data as { effective: { edits?: unknown } }).effective.edits : r.error.code;

describe("inheritance and get_conventions", () => {
  it("shows the rule with the layer that set it, and a child's level beside the parent's", async () => {
    await withVault({ files: TREE }, async (v) => {
      const r = await v.call("get_conventions", { vault: "test", path: "Soft/a.md" });
      expect(effectiveEdits(r)).toEqual({
        require_prev_hash: { value: true, source: "SCHEMA.md" },
        severity: {
          "*": { value: "block", source: "SCHEMA.md" },
          require_prev_hash: { value: "warn", source: "Soft/SCHEMA.md" },
        },
      });
    });
  });

  it("a child turns the rule off; concise output drops the sources", async () => {
    await withVault({ files: TREE }, async (v) => {
      const free = await v.call("get_conventions", { vault: "test", path: "Free" });
      expect(effectiveEdits(free)).toBeUndefined();
      const root = await v.call("get_conventions", { vault: "test", response_format: "concise" });
      expect(effectiveEdits(root)).toEqual({
        require_prev_hash: { value: true },
        severity: { "*": { value: "block" } },
      });
    });
  });

  it("a vault whose layers do not set the rule has no edits key", async () => {
    const files = { "SCHEMA.md": layer("  frontmatter:\n    required: [type]") };
    await withVault({ files }, async (v) => {
      const r = await v.call("get_conventions", { vault: "test", path: "a.md" });
      expect(r.ok && "edits" in (r.data as { effective: object }).effective).toBe(false);
    });
  });
});

describe("lint_wiki and the edit rule", () => {
  it("reports nothing: the rule is about a call, and the sweep sees no call", async () => {
    const hh = makeWikiHarness({
      files: {
        "SCHEMA.md": edits("    require_prev_hash: true\n    severity: block"),
        "wiki/a.md": "A note at rest.\n",
        "wiki/b.md": "Another.\n",
      },
    });
    try {
      const d = await hh.data("lint_wiki", { checks: ["conventions", "conventions_file"] });
      const kinds = (d.proposals as { kind: string }[]).map((p) => p.kind);
      expect(kinds.filter((k) => k.startsWith("conventions"))).toEqual([]);
    } finally {
      hh.v.cleanup();
    }
  });
});
