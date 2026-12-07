// The read-before-edit rule (`edits.require_prev_hash`) on the write paths. An edit of an existing
// note that carries no prev_hash warns under a warn rule and is refused under a block rule; the same
// edit with the note's hash is clean. A create, a move, a copy and a delete are never judged, and a
// tool with no prev_hash input is told which tools take one.
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { CapabilityCache } from "../src/bridge";
import type { ToolRegistry } from "../src/mcp/registry";
import { registerM3Tools } from "../src/tools/m3";
import { registerM4Tools } from "../src/tools/m4";
import { registerM6Tools } from "../src/tools/m6";
import { contentHash } from "../src/vault/paths";
import type { VaultRegistry } from "../src/vault/registry";
import { confirmedCall, expectClean, withVault } from "./conventions-helpers";
import type { TestVault, TestVaultOptions } from "./m1-helpers";
import { makeM6Vault } from "./m6-helpers";
import { makeWikiHarness } from "./wiki-test-helpers";

type Level = "warn" | "block";
const CODE = "edit_without_prev_hash";
const NOTE = "notes/n.md";
const DAILY = "2026-06-18.md";
const layer = (body: string): string => `---\nconventions:\n  version: 1\n${body}\n---\n# rules\n`;
const RULE = (level: Level): string =>
  layer(`  edits:\n    require_prev_hash: true\n    severity: ${level}`);
const TABLE = "| b | a |\n|---|---|\n| 2 | x |\n";

/** The M3 (table, periodic) and M4 (task) writers beside the M1 tools. */
const WRITERS = {
  conventions: true,
  registerTools: (registry: ToolRegistry, vaultRegistry: VaultRegistry) => {
    registerM3Tools(registry, { vaultRegistry });
    registerM4Tools(registry, {
      vaultRegistry,
      capabilities: new CapabilityCache(),
      bridgeFor: () => undefined,
    });
  },
};

interface Flag {
  path: string;
  code: string;
  level: string;
  source: string;
  message: string;
}
const flagsOf = (r: ToolResult): Flag[] => {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return (r.data as { conventions?: { warnings?: Flag[] } }).conventions?.warnings ?? [];
};
const codeOf = (r: ToolResult): string => (r.ok ? "ok" : r.error.code);
/** The violations a refusal carries; a call that was not refused is a test failure. */
const refusalOf = (r: ToolResult): { message: string; violations: Flag[] } => {
  if (r.ok || r.error.code !== "convention_blocked")
    throw new Error(`expected convention_blocked, got ${codeOf(r)}`);
  const details = r.error.details as { violations: Flag[] };
  return { message: r.error.message, violations: details.violations };
};
const flag = (level: Level, path = NOTE) =>
  expect.objectContaining({ code: CODE, level, path, source: "SCHEMA.md" });

const vault = (
  level: Level,
  files: Record<string, string>,
  body: (v: TestVault) => Promise<void>,
  opts: TestVaultOptions = {},
) => withVault({ ...WRITERS, ...opts, files: { "SCHEMA.md": RULE(level), ...files } }, body);

/** An edit tool that takes prev_hash: the note it starts from and the input that changes it. */
const HASH_TOOLS = [
  { tool: "write_note", body: "old\n", input: { mode: "upsert", content: "new\n" } },
  { tool: "append_note", body: "old\n", input: { content: "more\n" } },
  {
    tool: "patch_note",
    body: "# H\nold\n",
    input: { operation: "append", target_heading: "H", content: "more\n" },
  },
  {
    tool: "update_frontmatter",
    body: "old\n",
    input: { operation: "set", key: "status", value: "open" },
  },
  { tool: "add_tag", body: "old\n", input: { tag: "wip" } },
  { tool: "remove_tag", body: "---\ntags: [old]\n---\nbody\n", input: { tag: "old" } },
  { tool: "insert_table_row", body: TABLE, input: { values: ["3", "z"] } },
];

describe.each(HASH_TOOLS)("$tool on an existing note", (c) => {
  const edit = (v: TestVault, extra: Record<string, unknown> = {}) =>
    confirmedCall(v, c.tool, { vault: "test", path: NOTE, ...c.input, ...extra });

  it("without prev_hash under a warn rule the edit lands with a warning", async () => {
    await vault("warn", { [NOTE]: c.body }, async (v) => {
      expect(flagsOf(await edit(v))).toEqual([flag("warn")]);
      expect(v.read(NOTE)).not.toBe(c.body);
    });
  });

  it("without prev_hash under a block rule the edit is refused and says how to pass", async () => {
    await vault("block", { [NOTE]: c.body }, async (v) => {
      const refused = refusalOf(await edit(v));
      expect(refused.violations).toEqual([flag("block")]);
      expect(refused.violations[0]?.message).toContain("pass its content_hash as prev_hash");
      expect(refused.message).toContain("prev_hash");
      expect(v.read(NOTE)).toBe(c.body);
    });
  });

  it("with the note's hash the edit is clean, and a stale hash is still a CAS conflict", async () => {
    await vault("block", { [NOTE]: c.body }, async (v) => {
      const stale = await edit(v, { prev_hash: contentHash("something else\n") });
      expect(codeOf(stale)).toBe("concurrent_modification");
      expect(v.read(NOTE)).toBe(c.body);
      expectClean(await edit(v, { prev_hash: contentHash(c.body) }));
      expect(v.read(NOTE)).not.toBe(c.body);
    });
  });
});

/** An edit tool with no prev_hash input: it cannot carry the proof, whatever the caller read. */
const BLIND_TOOLS = [
  {
    tool: "update_task",
    path: NOTE,
    body: "- [ ] write the report\n",
    input: { path: NOTE, line: 1, set: { status: "done" } },
  },
  {
    tool: "append_to_periodic_note",
    path: DAILY,
    body: "morning\n",
    input: { period: "daily", date: "2026-06-18", content: "entry\n" },
  },
];

const TABLE_TOOLS = [
  "format_table",
  "insert_table_row",
  "insert_table_column",
  "sort_table_by_column",
];

describe.each(BLIND_TOOLS)("$tool, which takes no prev_hash", (c) => {
  const edit = (v: TestVault) => v.call(c.tool, { vault: "test", ...c.input });

  it("warns under a warn rule and the edit lands", async () => {
    await vault("warn", { [c.path]: c.body }, async (v) => {
      expect(flagsOf(await edit(v))).toEqual([flag("warn", c.path)]);
      expect(v.read(c.path)).not.toBe(c.body);
    });
  });

  it("is refused under a block rule, naming the tools that take a hash", async () => {
    await vault("block", { [c.path]: c.body }, async (v) => {
      const { violations } = refusalOf(await edit(v));
      expect(violations).toEqual([flag("block", c.path)]);
      expect(violations[0]?.message).toContain(`${c.tool} takes no prev_hash`);
      expect(violations[0]?.message).toContain("patch_note");
      for (const table of TABLE_TOOLS) expect(violations[0]?.message).toContain(table);
      expect(v.read(c.path)).toBe(c.body);
    });
  });
});

describe("what the rule never judges", () => {
  it("a create passes under a block rule, by every tool that can create", async () => {
    await vault("block", {}, async (v) => {
      const made = [
        await v.call("write_note", { vault: "test", mode: "create", path: NOTE, content: "x\n" }),
        await v.call("append_note", {
          vault: "test",
          path: "notes/appended.md",
          content: "x\n",
          create_if_missing: true,
        }),
        await v.call("append_to_periodic_note", {
          vault: "test",
          period: "daily",
          date: "2026-06-18",
          content: "entry\n",
        }),
      ];
      for (const r of made) expectClean(r);
      expect(v.read(DAILY)).toContain("entry");
    });
  });

  it("a move, a copy over an existing note and a delete pass under a block rule", async () => {
    const files = { [NOTE]: "old\n", "inbox/src.md": "src\n", "notes/gone.md": "bye\n" };
    const linking = { ...files, "notes/ref.md": "see [[n]]\n" };
    await vault("block", linking, async (v) => {
      const args = { vault: "test" };
      expectClean(await confirmedCall(v, "move_note", { ...args, from: NOTE, to: "notes/m.md" }));
      expect(v.read("notes/ref.md")).toBe("see [[m]]\n");
      const copy = { ...args, from: "inbox/src.md", to: "notes/m.md", overwrite: true };
      expectClean(await confirmedCall(v, "copy_note", copy));
      expect(v.read("notes/m.md")).toBe("src\n");
      const del = await confirmedCall(v, "delete_note", { ...args, path: "notes/gone.md" });
      expect(codeOf(del)).toBe("ok");
      expect(v.exists("notes/gone.md")).toBe(false);
    });
  });

  it("SCHEMA.md itself is edited without a hash", async () => {
    await vault("block", {}, async (v) => {
      const r = await v.call("append_note", { vault: "test", path: "SCHEMA.md", content: "x\n" });
      expect(codeOf(r)).toBe("ok");
    });
  });
});

describe("where the rule is not in force", () => {
  it("a vault whose layers do not set the rule edits as before", async () => {
    const files = { "SCHEMA.md": layer("  frontmatter:\n    required: [type]"), [NOTE]: "old\n" };
    await withVault({ ...WRITERS, files }, async (v) => {
      const r = await v.call("append_note", { vault: "test", path: NOTE, content: "more\n" });
      expect(flagsOf(r).map((w) => w.code)).toEqual(["missing_required"]);
    });
  });

  it("a child layer turns the rule off, and a named level beats the group's", async () => {
    const off = layer("  edits:\n    require_prev_hash: false");
    const soft = layer("  edits:\n    severity: { require_prev_hash: warn }");
    const files = { "free/SCHEMA.md": off, "free/n.md": "a\n", "soft/SCHEMA.md": soft };
    await vault("block", { ...files, "soft/n.md": "b\n" }, async (v) => {
      const append = (path: string) =>
        v.call("append_note", { vault: "test", path, content: "more\n" });
      expectClean(await append("free/n.md"));
      expect(flagsOf(await append("soft/n.md"))).toEqual([
        expect.objectContaining({ code: CODE, level: "warn", source: "SCHEMA.md" }),
      ]);
    });
  });
});

describe("restore_note, the warn-only write", () => {
  it("is never refused: without a hash it warns at the rule's level, with one it is clean", async () => {
    const opts = { snapshots: { enabled: true, retention: 10 } };
    const run = async (v: TestVault) => {
      const snap = await v.call("snapshot_note", { vault: "test", path: NOTE });
      const id = snap.ok ? (snap.data as { snapshot_id: number }).snapshot_id : -1;
      const restore = (extra: Record<string, unknown>) =>
        confirmedCall(v, "restore_note", { vault: "test", path: NOTE, snapshot_id: id, ...extra });
      v.write(NOTE, "newer\n");
      expect(flagsOf(await restore({}))).toEqual([flag("block")]);
      expect(v.read(NOTE)).toBe("old\n");
      v.write(NOTE, "newest\n");
      expectClean(await restore({ prev_hash: contentHash("newest\n") }));
    };
    await vault("block", { [NOTE]: "old\n" }, run, opts);
  });
});

describe("what a caller with a narrow read ACL learns", () => {
  const HIDDEN = "UNREADABLE-MARKER body\n";
  const append = (v: TestVault) =>
    v.call("append_note", { vault: "test", path: NOTE, content: "more\n" });

  it("a caller who may write the note but not read it is exempt, and gets no bytes", async () => {
    const acl = { readPaths: ["SCHEMA.md"], writePaths: ["**"] };
    for (const level of ["block", "warn"] as const)
      await vault(
        level,
        { [NOTE]: HIDDEN },
        async (v) => {
          const r = await append(v);
          expect(r.ok).toBe(true);
          expect(flagsOf(r)).toEqual([]);
          expect(JSON.stringify(r)).not.toContain("UNREADABLE-MARKER");
          expect(JSON.stringify(r)).not.toContain(contentHash(HIDDEN));
          expect(v.read(NOTE)).toContain("more");
        },
        { acl },
      );
  });

  it("a caller who cannot read the layer is not under its rule", async () => {
    const acl = { readPaths: ["notes/**"], writePaths: ["**"] };
    await vault("block", { [NOTE]: "old\n" }, async (v) => expectClean(await append(v)), { acl });
  });
});

const itemCodes = (r: ToolResult): (string | undefined)[] =>
  r.ok
    ? (r.data as { results: { error?: { code: string } }[] }).results.map((x) => x.error?.code)
    : [r.error.code];
/** A vault with the bulk tools, the rule at the root and one existing note. */
const bulk = (level: Level) =>
  makeM6Vault({
    conventions: true,
    files: { "SCHEMA.md": RULE(level), [NOTE]: "old\n" },
    register: (reg, deps) =>
      registerM6Tools(reg, {
        ...deps,
        toolSurface: () => ({ config: reg.visibilityConfig(), tools: reg.list() }),
      }),
  });

describe("the bulk tools, which take no prev_hash", () => {
  const items = [
    { path: NOTE, content: "new\n", mode: "upsert" },
    { path: "notes/fresh.md", content: "y\n", mode: "upsert" },
  ];

  it("bulk_create_notes refuses only the item that replaces a note; under warn it warns", async () => {
    const blocked = bulk("block");
    const warned = bulk("warn");
    try {
      const r = await blocked.callConfirmed("bulk_create_notes", { vault: "test", items });
      expect(itemCodes(r)).toEqual(["convention_blocked", undefined]);
      expect(blocked.read(NOTE)).toBe("old\n");
      expect(blocked.read("notes/fresh.md")).toBe("y\n");
      const w = await warned.callConfirmed("bulk_create_notes", { vault: "test", items });
      expect(flagsOf(w)).toEqual([flag("warn")]);
      expect(warned.read(NOTE)).toBe("new\n");
    } finally {
      blocked.cleanup();
      warned.cleanup();
    }
  });

  it("bulk_set_property is refused per note under block, and bulk_move_notes is not judged", async () => {
    const v = bulk("block");
    try {
      const set = { vault: "test", paths: [NOTE], key: "status", value: "open" };
      expect(itemCodes(await v.callConfirmed("bulk_set_property", set))).toEqual([
        "convention_blocked",
      ]);
      expect(v.read(NOTE)).toBe("old\n");
      const moves = [{ from: NOTE, to: "notes/moved.md" }];
      const moved = await v.callConfirmed("bulk_move_notes", {
        vault: "test",
        dry_run: false,
        moves,
      });
      expect(itemCodes(moved)).toEqual([undefined]);
      expect(flagsOf(moved)).toEqual([]);
      expect(v.read("notes/moved.md")).toBe("old\n");
    } finally {
      v.cleanup();
    }
  });
});

describe("commit_wiki_page, whose patches each carry a hash", () => {
  it("passes a block rule: the patched note's hash is the proof", async () => {
    const mentions = "Notes\n\nI rely on learning techniques.\n";
    const hh = makeWikiHarness({
      conventions: true,
      wikiFolder: "wiki",
      files: { "SCHEMA.md": RULE("block"), "wiki/Mentions.md": mentions },
    });
    try {
      const r = await hh.v.call("commit_wiki_page", {
        vault: "test",
        topic: "Learning techniques",
        type: "concept",
        page: { path: "wiki/Learning techniques.md", body: "# Learning techniques\n" },
        patches: [
          { path: "wiki/Mentions.md", prev_hash: contentHash(mentions), operation: "link" },
        ],
      });
      expect(codeOf(r)).toBe("ok");
      const linked = hh.v.read("wiki/Mentions.md");
      expect(linked).toContain("[[Learning techniques]]");
      const again = await hh.v.call("commit_wiki_page", {
        vault: "test",
        topic: "Spaced repetition",
        type: "concept",
        page: { path: "wiki/Spaced repetition.md", body: "# Spaced repetition\n" },
        patches: [{ path: "wiki/Mentions.md", prev_hash: contentHash(linked), operation: "link" }],
      });
      expect(codeOf(again)).toBe("ok");
    } finally {
      hh.v.cleanup();
    }
  });
});
