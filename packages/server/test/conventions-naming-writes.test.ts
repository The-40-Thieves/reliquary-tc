// The file-name, folder placement and link rules on the write paths the frontmatter rules are checked
// on: a create, a move or copy into the folder, and the bulk tools. One table of rules, one set of
// scenarios: a warn rule lets the write land with a warning, a block rule refuses it and writes nothing.
import { linkSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import { registerM6Tools } from "../src/tools/m6";
import { confirmedCall } from "./conventions-helpers";
import type { TestVault } from "./m1-helpers";
import { makeM6Vault } from "./m6-helpers";

type Level = "warn" | "block";
const layer = (body: string): string => `---\nconventions:\n  version: 1\n${body}\n---\n# rules\n`;

interface RuleCase {
  name: string;
  code: string;
  /** The Strict/SCHEMA.md layer at this level. */
  rules: (level: Level) => string;
  /** Files beside the layer. */
  files?: Record<string, string>;
  /** A note that breaks the rule in Strict/, and one that keeps it. */
  bad: { path: string; content: string };
  good: { path: string; content: string };
}

const CASES: RuleCase[] = [
  {
    name: "filenames.pattern",
    code: "filename_pattern",
    rules: (level) =>
      layer(`  filenames:\n    pattern: '^[a-z0-9-]+\\.md$'\n    severity: ${level}`),
    bad: { path: "Strict/Bad Name.md", content: "x\n" },
    good: { path: "Strict/good-name.md", content: "x\n" },
  },
  {
    name: "filenames.unique",
    code: "filename_not_unique",
    rules: (level) => layer(`  filenames:\n    unique: true\n    severity: { unique: ${level} }`),
    files: { "Other/Taken.md": "the first note of this name\n" },
    bad: { path: "Strict/taken.md", content: "x\n" },
    good: { path: "Strict/free.md", content: "x\n" },
  },
  {
    name: "placement.allowed_types",
    code: "type_not_allowed_here",
    rules: (level) => layer(`  placement:\n    allowed_types: [meeting]\n    severity: ${level}`),
    bad: { path: "Strict/n.md", content: "---\ntype: idea\n---\nx\n" },
    good: { path: "Strict/n.md", content: "---\ntype: meeting\n---\nx\n" },
  },
  {
    name: "placement.file_types",
    code: "file_type_not_allowed",
    rules: (level) => layer(`  placement:\n    file_types: [canvas, .PNG]\n    severity: ${level}`),
    files: { "Strict/Notes/SCHEMA.md": layer("  placement:\n    file_types: [md]") },
    bad: { path: "Strict/n.md", content: "x\n" },
    good: { path: "Strict/Notes/n.md", content: "x\n" },
  },
  {
    name: "links.style",
    code: "link_not_wikilink",
    rules: (level) => layer(`  links:\n    style: wikilink\n    severity: ${level}`),
    bad: { path: "Strict/n.md", content: "See [the target](target.md).\n" },
    good: { path: "Strict/n.md", content: "See [[target]] and [the site](https://example.com).\n" },
  },
  {
    name: "links.dangling",
    code: "link_dangling",
    rules: (level) => layer(`  links:\n    dangling: false\n    severity: { dangling: ${level} }`),
    files: { "Other/target.md": "a note to link to\n" },
    bad: { path: "Strict/n.md", content: "See [[nowhere]].\n" },
    good: { path: "Strict/n.md", content: "See [[target]] and ![[diagram.png]].\n" },
  },
  {
    name: "links.parent",
    code: "link_parent_missing",
    rules: (level) => layer(`  links:\n    parent: true\n    severity: ${level}`),
    files: { "Strict/Strict.md": "The index note of the folder.\n" },
    bad: { path: "Strict/n.md", content: "No way up.\n" },
    good: { path: "Strict/n.md", content: "Up: [[Strict]].\n" },
  },
];

interface Warning {
  path: string;
  code: string;
  level: string;
  source: string;
}
const warningsOf = (r: ToolResult): Warning[] => {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return (r.data as { conventions?: { warnings?: Warning[] } }).conventions?.warnings ?? [];
};
const codeOf = (r: ToolResult): string => (r.ok ? "ok" : r.error.code);
const itemErrors = (r: ToolResult): (string | undefined)[] =>
  r.ok
    ? (r.data as { results: { error?: { code: string } }[] }).results.map((x) => x.error?.code)
    : [r.error.code];

const made: { cleanup(): void }[] = [];
afterEach(() => {
  for (const v of made.splice(0)) v.cleanup();
});

function vaultOf(
  files: Record<string, string>,
  acl?: { readPaths: string[]; writePaths: string[] },
) {
  const v = makeM6Vault({
    conventions: true,
    files,
    ...(acl ? { acl } : {}),
    register: (reg, deps) =>
      registerM6Tools(reg, {
        ...deps,
        toolSurface: () => ({ config: reg.visibilityConfig(), tools: reg.list() }),
      }),
  });
  made.push(v);
  return v;
}
const vaultFor = (c: RuleCase, level: Level, extra: Record<string, string> = {}) =>
  vaultOf({ "Strict/SCHEMA.md": c.rules(level), ...c.files, ...extra });
/** An M1 tool behind the confirmation gate: the token is minted from the refusal's own args hash. */
const confirmed = (v: ReturnType<typeof vaultOf>, name: string, input: Record<string, unknown>) =>
  confirmedCall(v as unknown as TestVault, name, input);
const create = (v: ReturnType<typeof vaultOf>, n: { path: string; content: string }) =>
  v.call("write_note", { vault: "test", mode: "create", ...n });

describe.each(CASES)("$name on the write paths", (c) => {
  const flagged = (level: Level) =>
    expect.objectContaining({
      code: c.code,
      level,
      path: c.bad.path,
      source: "Strict/SCHEMA.md",
    });

  it("a create under a warn rule lands with a warning", async () => {
    const v = vaultFor(c, "warn");
    expect(warningsOf(await create(v, c.bad))).toEqual([flagged("warn")]);
    expect(v.read(c.bad.path)).toBe(c.bad.content);
  });

  it("a create under a block rule is refused and writes nothing; a compliant create is clean", async () => {
    const v = vaultFor(c, "block");
    const refused = await create(v, c.bad);
    expect(codeOf(refused)).toBe("convention_blocked");
    expect(v.exists(c.bad.path)).toBe(false);
    const ok = await create(v, c.good);
    expect(warningsOf(ok)).toEqual([]);
    expect(v.read(c.good.path)).toBe(c.good.content);
  });

  it.each(["move_note", "copy_note"])(
    "%s into the folder is refused under a block rule and leaves both ends alone",
    async (tool) => {
      const v = vaultFor(c, "block", { "Inbox/src.md": c.bad.content });
      const r = await confirmed(v, tool, { vault: "test", from: "Inbox/src.md", to: c.bad.path });
      expect(codeOf(r)).toBe("convention_blocked");
      expect(v.exists(c.bad.path)).toBe(false);
      expect(v.read("Inbox/src.md")).toBe(c.bad.content);
    },
  );

  it("move_note into the folder under a warn rule moves the note and warns at the destination", async () => {
    const v = vaultFor(c, "warn", { "Inbox/src.md": c.bad.content });
    const r = await confirmed(v, "move_note", {
      vault: "test",
      from: "Inbox/src.md",
      to: c.bad.path,
    });
    expect(warningsOf(r)).toEqual([flagged("warn")]);
    expect(v.exists("Inbox/src.md")).toBe(false);
  });

  it("bulk_create_notes fails only the blocked item; under warn it writes both and warns", async () => {
    const other = { path: "Elsewhere/free-item.md", content: "y\n" };
    const blocked = vaultFor(c, "block");
    const r = await blocked.callConfirmed("bulk_create_notes", {
      vault: "test",
      items: [c.bad, other],
    });
    expect(itemErrors(r)).toEqual(["convention_blocked", undefined]);
    expect(blocked.exists(c.bad.path)).toBe(false);
    expect(blocked.read(other.path)).toBe(other.content);

    const warned = vaultFor(c, "warn");
    const w = await warned.callConfirmed("bulk_create_notes", {
      vault: "test",
      items: [c.bad, other],
    });
    expect(itemErrors(w)).toEqual([undefined, undefined]);
    expect(warningsOf(w)).toEqual([flagged("warn")]);
    expect(warned.read(c.bad.path)).toBe(c.bad.content);
  });

  it("bulk_move_notes refuses the batch under a block rule, and dry_run reports would_block", async () => {
    const moves = [{ from: "Inbox/src.md", to: c.bad.path }];
    const v = vaultFor(c, "block", { "Inbox/src.md": c.bad.content });
    const dry = await v.callConfirmed("bulk_move_notes", { vault: "test", dry_run: true, moves });
    const rows = dry.ok
      ? (dry.data as { results: { would_block?: { code: string } }[] }).results
      : [];
    expect(rows[0]?.would_block?.code).toBe("convention_blocked");
    const real = await v.callConfirmed("bulk_move_notes", { vault: "test", dry_run: false, moves });
    expect(itemErrors(real)).toContain("convention_blocked");
    expect(v.exists(c.bad.path)).toBe(false);
    expect(v.read("Inbox/src.md")).toBe(c.bad.content);
  });
});

describe("what a write already had is not counted again", () => {
  const unique = CASES[1] as RuleCase;
  const pattern = CASES[0] as RuleCase;

  it("an edit of a note whose name already breaks a block rule passes", async () => {
    const v = vaultFor(pattern, "block", { [pattern.bad.path]: "old\n" });
    const r = await confirmed(v, "write_note", {
      vault: "test",
      mode: "upsert",
      path: pattern.bad.path,
      content: "new\n",
    });
    expect(warningsOf(r)).toEqual([expect.objectContaining({ code: "filename_pattern" })]);
    expect(v.read(pattern.bad.path)).toBe("new\n");
  });

  it("a rename to another bad name is a new violation; a move that keeps the name is not", async () => {
    const v = vaultFor(pattern, "block", { [pattern.bad.path]: "old\n" });
    const move = (to: string) =>
      confirmed(v, "move_note", { vault: "test", from: pattern.bad.path, to });
    expect(codeOf(await move("Strict/Worse Name.md"))).toBe("convention_blocked");
    expect(v.read(pattern.bad.path)).toBe("old\n");
    expect(codeOf(await move("Strict/Sub/Bad Name.md"))).toBe("ok");
  });

  it("a move keeps its own name: the source is not the other note", async () => {
    const v = vaultFor(unique, "block", { "Inbox/solo.md": "x\n" });
    const r = await confirmed(v, "move_note", {
      vault: "test",
      from: "Inbox/solo.md",
      to: "Strict/solo.md",
    });
    expect(warningsOf(r)).toEqual([]);
    expect(v.read("Strict/solo.md")).toBe("x\n");
  });

  it("a copy that keeps the name makes a second note of that name and is refused", async () => {
    const v = vaultFor(unique, "block", { "Inbox/solo.md": "x\n" });
    const r = await confirmed(v, "copy_note", {
      vault: "test",
      from: "Inbox/solo.md",
      to: "Strict/solo.md",
    });
    expect(codeOf(r)).toBe("convention_blocked");
    expect(v.exists("Strict/solo.md")).toBe(false);
  });

  it("two notes of one name created by one bulk call: the second is refused", async () => {
    const v = vaultFor(unique, "block");
    const r = await v.callConfirmed("bulk_create_notes", {
      vault: "test",
      items: [
        { path: "Strict/twin.md", content: "a\n" },
        { path: "Strict/Sub/Twin.md", content: "b\n" },
      ],
    });
    expect(itemErrors(r)).toEqual([undefined, "convention_blocked"]);
  });

  it("a link resolves to a note the same bulk call created before it, not to one it creates after", async () => {
    const dangling = CASES.find((c) => c.name === "links.dangling") as RuleCase;
    const v = vaultFor(dangling, "block");
    const r = await v.callConfirmed("bulk_create_notes", {
      vault: "test",
      items: [
        { path: "Strict/first.md", content: "x\n" },
        { path: "Strict/second.md", content: "[[first]]\n" },
        { path: "Strict/third.md", content: "[[fourth]]\n" },
        { path: "Strict/fourth.md", content: "y\n" },
      ],
    });
    expect(itemErrors(r)).toEqual([undefined, undefined, "convention_blocked", undefined]);
  });

  it("a batch of moves is judged on the names it leaves behind", async () => {
    const v = vaultFor(unique, "block", { "Inbox/foo.md": "f\n", "Inbox/bar.md": "b\n" });
    const moves = [
      { from: "Inbox/foo.md", to: "Strict/bar.md" },
      { from: "Inbox/bar.md", to: "Strict/baz.md" },
    ];
    const dry = await v.callConfirmed("bulk_move_notes", { vault: "test", dry_run: true, moves });
    expect(JSON.stringify(dry)).not.toContain("would_block");
    const real = await v.callConfirmed("bulk_move_notes", { vault: "test", dry_run: false, moves });
    expect(itemErrors(real)).toEqual([undefined, undefined]);
    expect(v.read("Strict/bar.md")).toBe("f\n");
    expect(v.read("Strict/baz.md")).toBe("b\n");
  });

  it("two moves of one batch onto one name: the second is refused", async () => {
    const v = vaultFor(unique, "block", { "Inbox/a.md": "a\n", "Inbox/b.md": "b\n" });
    const real = await v.callConfirmed("bulk_move_notes", {
      vault: "test",
      dry_run: false,
      moves: [
        { from: "Inbox/a.md", to: "Strict/same.md" },
        { from: "Inbox/b.md", to: "Strict/Sub/same.md" },
      ],
    });
    expect(itemErrors(real)).toContain("convention_blocked");
  });

  it("a hard-linked note, which read_note refuses, does not hold a name", async () => {
    const v = vaultOf(
      { "Strict/SCHEMA.md": unique.rules("block"), "Secret/taken.md": "s\n" },
      { readPaths: ["Strict/**"], writePaths: ["Strict/**"] },
    );
    mkdirSync(join(v.root, "Strict", "Linked"), { recursive: true });
    linkSync(join(v.root, "Secret", "taken.md"), join(v.root, "Strict", "Linked", "taken.md"));
    const r = await create(v, unique.bad);
    expect(warningsOf(r)).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("Linked");
  });

  it("a name only a note the caller cannot read has is not reported", async () => {
    const v = vaultOf(
      { "Strict/SCHEMA.md": unique.rules("block"), "Secret/taken.md": "s\n" },
      { readPaths: ["Strict/**"], writePaths: ["Strict/**"] },
    );
    const r = await create(v, unique.bad);
    expect(warningsOf(r)).toEqual([]);
  });
});
