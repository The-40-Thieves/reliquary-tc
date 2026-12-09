// The near-duplicate-name rule of a conventions layer (`filenames.near_duplicate`, GH #1331): how the
// key is parsed and inherited, where get_conventions shows it, and what creating a note does under
// it. The rule only warns: a note created with a name that differs from a readable note's name by
// case, spacing or punctuation alone lands and carries the warning. An equal name is left to
// `filenames.unique`, an edit of an existing note is not judged, and a note the caller cannot read
// is never the reason for a warning.
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { NoteNames } from "../src/conventions/naming";
import { looseNameKey } from "../src/conventions/near-names";
import { parseConventionsLayer } from "../src/conventions/parse";
import { registerM6Tools } from "../src/tools/m6";
import { CHECKED, confirmedCall, expectClean, withVault } from "./conventions-helpers";
import type { TestVault, TestVaultOptions } from "./m1-helpers";
import { makeM6Vault } from "./m6-helpers";

const CODE = "filename_near_duplicate";
const HELD = "Notes/Project Plan.md";
const layer = (body: string): string => `---\nconventions:\n  version: 1\n${body}\n---\n# rules\n`;
const filenames = (body: string): string => layer(`  filenames:\n${body}`);
const RULE = filenames("    near_duplicate: true");
const parse = (text: string) => parseConventionsLayer(text, "SCHEMA.md");

interface Flag {
  path: string;
  code: string;
  level: string;
  source: string;
  message: string;
  values?: string[];
}
/** The convention warnings a successful write carries; a refused write fails the test. */
function flagsOf(r: ToolResult): Flag[] {
  expect(r.ok ? "ok" : `${r.error.code}: ${r.error.message}`).toBe("ok");
  const data = (r.ok ? r.data : {}) as { conventions?: { warnings?: Flag[] } };
  return data.conventions?.warnings ?? [];
}
const codesOf = (r: ToolResult): string[] => flagsOf(r).map((f) => f.code);
type Body = (v: TestVault) => Promise<void>;
const vault = (files: Record<string, string>, body: Body) => withVault({ ...CHECKED, files }, body);
const create = (v: TestVault, path: string) =>
  v.call("write_note", { vault: "test", mode: "create", path, content: "new\n" });
/** The vault every write scenario starts from: the rule on Strict/, and one note held elsewhere. */
const TREE = { "Strict/SCHEMA.md": RULE, [HELD]: "the note to extend\n" };

describe("parsing the near-duplicate rule", () => {
  it("reads true, and false and null as the markers that turn an inherited rule off", () => {
    const on = parse(RULE);
    expect(on.warnings).toEqual([]);
    expect(on.layer).toMatchObject({ filenameNearDuplicate: true });
    for (const off of ["false", "null"]) {
      const parsed = parse(filenames(`    near_duplicate: ${off}`));
      expect(parsed.warnings).toEqual([]);
      expect(parsed.layer).toMatchObject({ filenameNearDuplicate: false });
    }
  });

  it("reports a value that is not true or false and still applies the rest of the layer", () => {
    const { layer: parsed, warnings } = parse(
      filenames("    near_duplicate: fuzzy\n    unique: true"),
    );
    expect(warnings).toEqual([
      "`conventions.filenames.near_duplicate` must be true or false; ignored",
    ]);
    expect(parsed).not.toHaveProperty("filenameNearDuplicate");
    expect(parsed?.filenameUnique).toBe(true);
  });

  it("takes no level: one named for it is dropped with a warning", () => {
    const { layer: parsed, warnings } = parse(
      filenames("    near_duplicate: true\n    severity: { near_duplicate: block, unique: block }"),
    );
    expect(warnings).toEqual([
      "`conventions.filenames.severity.near_duplicate`: the rule only warns and takes no level; dropped",
    ]);
    expect(parsed?.filenameSeverity).toEqual({ unique: "block" });
    expect(parsed?.filenameNearDuplicate).toBe(true);
  });
});

/** The `filenames` group get_conventions shows for `input` (a path, a response format). */
async function shown(v: TestVault, input: Record<string, unknown>): Promise<unknown> {
  const r = await v.call("get_conventions", { vault: "test", ...input });
  return r.ok
    ? (r.data as { effective: { filenames?: unknown } }).effective.filenames
    : r.error.code;
}

describe("inheritance and get_conventions", () => {
  const files = {
    "SCHEMA.md": RULE,
    "Free/SCHEMA.md": filenames("    near_duplicate: false"),
    "Plain/SCHEMA.md": layer("  frontmatter:\n    required: [type]"),
  };

  it("shows the rule with the layer that set it, and without it in concise output", async () => {
    await withVault({ files }, async (v) => {
      expect(await shown(v, { path: "Plain/a.md" })).toEqual({
        near_duplicate: { value: true, source: "SCHEMA.md" },
      });
      expect(await shown(v, { response_format: "concise" })).toEqual({
        near_duplicate: { value: true },
      });
    });
  });

  it("a child turns the rule off, and a vault that never set it has no key", async () => {
    await withVault({ files }, async (v) => {
      expect(await shown(v, { path: "Free" })).toBeUndefined();
    });
    await withVault({ files: { "SCHEMA.md": files["Plain/SCHEMA.md"] } }, async (v) => {
      expect(await shown(v, { path: "a.md" })).toBeUndefined();
    });
  });
});

describe("what counts as a closely matching name", () => {
  const NEAR = [
    "project plan.md",
    "PROJECT PLAN.md",
    "project-plan.md",
    "Project_Plan.md",
    "ProjectPlan.md",
    "Project  Plan.md",
    "Project.Plan.md",
    "(Project) Plan.md",
  ];
  const DIFFERENT = ["Project Plans.md", "Project Plan 2.md", "Plan Project.md", "Project Pan.md"];

  it.each(NEAR)("creating Strict/%s warns and names the note that is there", async (name) => {
    await vault(TREE, async (v) => {
      const path = `Strict/${name}`;
      const flags = flagsOf(await create(v, path));
      expect(flags).toEqual([
        expect.objectContaining({
          code: CODE,
          level: "warn",
          path,
          property: "filename",
          source: "Strict/SCHEMA.md",
          values: [HELD],
        }),
      ]);
      expect(flags[0]?.message).toContain(HELD);
      expect(v.read(path)).toBe("new\n");
    });
  });

  it.each(DIFFERENT)("creating Strict/%s is clean: the name is a different one", async (name) => {
    await vault(TREE, async (v) => expectClean(await create(v, `Strict/${name}`)));
  });

  it("an equal name is left to filenames.unique, which is silent when it is not set", async () => {
    await vault(TREE, async (v) => expectClean(await create(v, "Strict/Project Plan.md")));
  });

  it("an equal name under filenames.unique gets that rule's warning and no second one", async () => {
    const both = filenames("    near_duplicate: true\n    unique: true");
    await vault({ ...TREE, "Strict/SCHEMA.md": both }, async (v) => {
      expect(codesOf(await create(v, "Strict/a/Project Plan.md"))).toEqual(["filename_not_unique"]);
      // A name that differs by case alone is the same name to filenames.unique: it speaks, alone.
      expect(codesOf(await create(v, "Strict/b/project plan.md"))).toEqual(["filename_not_unique"]);
      expect(codesOf(await create(v, "Strict/c/project-plan.md"))).toEqual([CODE]);
    });
  });

  it("names every readable note that matches, in path order", async () => {
    const files = { ...TREE, "Archive/project_plan.md": "an older one\n" };
    await vault(files, async (v) => {
      const flags = flagsOf(await create(v, "Strict/project-plan.md"));
      expect(flags.map((f) => f.values)).toEqual([["Archive/project_plan.md", HELD]]);
    });
  });
});

describe("the rule only warns", () => {
  it("a group level of block does not refuse the create", async () => {
    const strict = filenames("    near_duplicate: true\n    severity: block");
    await vault({ ...TREE, "Strict/SCHEMA.md": strict }, async (v) => {
      const flags = flagsOf(await create(v, "Strict/project-plan.md"));
      expect(flags).toEqual([expect.objectContaining({ code: CODE, level: "warn" })]);
      expect(v.exists("Strict/project-plan.md")).toBe(true);
    });
  });
});

describe("what counts as creating a note", () => {
  const files = { ...TREE, "Strict/project-plan.md": "already here\n" };

  it("an overwrite and an edit of a note that is already there are not judged", async () => {
    await vault(files, async (v) => {
      const path = "Strict/project-plan.md";
      const again = { vault: "test", mode: "overwrite", path, content: "again\n" };
      expectClean(await confirmedCall(v, "write_note", again));
      expectClean(await v.call("append_note", { vault: "test", path, content: "more\n" }));
    });
  });

  it("a move and a copy to a new path are judged like a create", async () => {
    await vault({ ...TREE, "Inbox/project-plan.md": "draft\n" }, async (v) => {
      const from = "Inbox/project-plan.md";
      const copied = await confirmedCall(v, "copy_note", {
        vault: "test",
        from,
        to: "Strict/copy/project_plan.md",
      });
      expect(flagsOf(copied).map((f) => [f.code, f.values])).toEqual([[CODE, [from, HELD]]]);
      const moved = await confirmedCall(v, "move_note", {
        vault: "test",
        from,
        to: "Strict/project-plan.md",
      });
      // The place the note left holds no name: only the other notes are named.
      expect(flagsOf(moved).map((f) => [f.code, f.values])).toEqual([
        [CODE, [HELD, "Strict/copy/project_plan.md"]],
      ]);
    });
  });

  it("a rename that changes only spacing does not match the note being renamed", async () => {
    await vault({ "Strict/SCHEMA.md": RULE, "Strict/Project Plan.md": "x\n" }, async (v) => {
      const moved = await confirmedCall(v, "move_note", {
        vault: "test",
        from: "Strict/Project Plan.md",
        to: "Strict/project-plan.md",
      });
      expectClean(moved);
    });
  });
});

describe("a near duplicate the caller cannot read", () => {
  const acl = { acl: { readPaths: ["Strict/**"], writePaths: ["Strict/**"] } };
  const hidden = { "Strict/SCHEMA.md": RULE, "Private/Project Plan.md": "secret\n" };
  const absent = { "Strict/SCHEMA.md": RULE };
  /** The whole result of creating Strict/project-plan.md in a vault of `files` under `opts`. */
  const created = (files: Record<string, string>, opts: TestVaultOptions): Promise<ToolResult> =>
    withVault({ ...CHECKED, ...opts, files }, (v) => create(v, "Strict/project-plan.md"));
  /** What the caller is sent, less the call's own timing. */
  const wire = (r: ToolResult): string => JSON.stringify(r.ok ? r.data : r.error);

  it("is the reason for a warning only for a caller who may read it", async () => {
    const open = await created(hidden, {});
    expect(codesOf(open)).toEqual([CODE]);
  });

  it("gets the response a vault without that note gives, byte for byte", async () => {
    const blind = await created(hidden, acl);
    expect(wire(blind)).not.toContain("Private");
    expect(wire(blind)).toBe(wire(await created(absent, acl)));
    expectClean(blind);
  });

  it("is left out of the notes a warning names, and of their count", async () => {
    const mixed = { ...hidden, "Strict/Project_Plan.md": "readable\n" };
    const partly = await created(mixed, acl);
    const alone = await created({ ...absent, "Strict/Project_Plan.md": "readable\n" }, acl);
    expect(flagsOf(partly).map((f) => f.values)).toEqual([["Strict/Project_Plan.md"]]);
    expect(wire(partly)).toBe(wire(alone));
  });
});

describe("creating a note without the rule", () => {
  const VAULTS: { name: string; files: Record<string, string> }[] = [
    {
      name: "the rule on another folder only",
      files: {
        "Strict/SCHEMA.md": RULE,
        "Loose/SCHEMA.md": layer("  frontmatter:\n    type_key: kind"),
      },
    },
    {
      name: "other conventions",
      files: { "SCHEMA.md": filenames("    pattern: '^[A-Za-z0-9 _-]+\\.md$'") },
    },
    { name: "no SCHEMA.md at all", files: {} },
  ];

  it.each(VAULTS)("is clean beside a near duplicate in a vault with $name", async (c) => {
    await vault({ ...c.files, [HELD]: "x\n" }, async (v) => {
      expectClean(await create(v, "Loose/project-plan.md"));
    });
  });
});

describe("the key closely matching names share", () => {
  it("drops the extension, case, whitespace, separators and punctuation, and nothing else", () => {
    const key = looseNameKey("a/Project Plan.md");
    for (const same of [
      "project-plan.MD",
      "x/y/PROJECT_PLAN.md",
      "Project\u00a0Plan.md",
      "[Project].Plan",
    ])
      expect(looseNameKey(same)).toBe(key);
    expect(looseNameKey("C++.md")).not.toBe(looseNameKey("C.md"));
    expect(looseNameKey("Plan 1.md")).not.toBe(looseNameKey("Plan 2.md"));
    // NFC: a composed and a decomposed letter are one name.
    expect(looseNameKey("Caf\u00e9.md")).toBe(looseNameKey("Cafe\u0301.md"));
    expect(looseNameKey("Cafe.md")).not.toBe(looseNameKey("Caf\u00e9.md"));
  });

  it("a name with nothing left matches nothing, and a later add is seen by the lookup", () => {
    const names = new NoteNames(["a/---.md", "b/___.md", "a/Road Map.md"]);
    const near = names.near(new Set());
    expect(near("c/....md")).toEqual([]);
    expect(near("c/road-map.md")).toEqual(["a/Road Map.md"]);
    names.add("0/ROADMAP.md");
    expect(near("c/road-map.md")).toEqual(["0/ROADMAP.md", "a/Road Map.md"]);
    expect(names.near(new Set(["a/Road Map.md"]))("c/road-map.md")).toEqual(["0/ROADMAP.md"]);
    // The same name as written is not a near duplicate, wherever it is.
    expect(near("z/Road Map.md")).toEqual(["0/ROADMAP.md"]);
  });
});

describe("bulk_create_notes under the rule", () => {
  it("judges each created item against the vault and the batch's other items", async () => {
    const v = makeM6Vault({
      conventions: true,
      files: TREE,
      register: (reg, deps) => {
        const toolSurface = () => ({ config: reg.visibilityConfig(), tools: reg.list() });
        registerM6Tools(reg, { ...deps, toolSurface });
      },
    });
    try {
      const items = ["Strict/road map.md", "Strict/road-map.md", "Strict/project_plan.md"];
      const r = await v.callConfirmed("bulk_create_notes", {
        vault: "test",
        items: items.map((path) => ({ path, content: "x\n" })),
      });
      expect(flagsOf(r).map((f) => [f.path, f.values])).toEqual([
        ["Strict/road map.md", ["Strict/road-map.md"]],
        ["Strict/road-map.md", ["Strict/road map.md"]],
        ["Strict/project_plan.md", [HELD]],
      ]);
    } finally {
      v.cleanup();
    }
  });
});
