// The file-name rules (`filenames.pattern`, `filenames.unique`) and the folder placement rules
// (`placement.allowed_types`, `placement.file_types`): how a layer is parsed, which names a pattern
// accepts, how the rules inherit, and where get_conventions and lint_wiki show them.
import { describe, expect, it } from "vitest";
import { checkNote } from "../src/conventions/check";
import { parseConventionsLayer } from "../src/conventions/parse";
import { resolveConventions } from "../src/conventions/resolve";
import { withVault } from "./conventions-helpers";
import { makeWikiHarness } from "./wiki-test-helpers";

const layer = (body: string): string => `---\nconventions:\n  version: 1\n${body}\n---\n`;
const DATED = "'^\\d{4}-\\d{2}-\\d{2} [a-z0-9-]+\\.md$'";

describe("parsing the naming rules", () => {
  it("keeps the patterns it can match safely and reports each one it cannot", () => {
    const unsafe = ["^(a+)+$", "^a|b$", "^(?=x)y$", "^\\1$", "^a+?$", "^[a-z$", "^a{2,1}$", "a^b"];
    const { layer: parsed, warnings } = parseConventionsLayer(
      layer(
        `  filenames:\n    pattern:\n      - '^[a-z]+\\.md$'\n${unsafe.map((p) => `      - '${p}'`).join("\n")}`,
      ),
      "SCHEMA.md",
    );
    expect(parsed?.filenamePatterns).toEqual(["^[a-z]+\\.md$"]);
    for (const p of unsafe)
      expect(warnings).toContainEqual(expect.stringContaining(`filenames.pattern "${p}"`));
    expect(warnings).toHaveLength(unsafe.length);
  });

  it("a list whose every pattern is refused sets no rule, so an inherited one stays", () => {
    const { layer: parsed } = parseConventionsLayer(
      layer("  filenames:\n    pattern: '^(a|b)$'"),
      "SCHEMA.md",
    );
    expect(parsed?.filenamePatterns).toBeUndefined();
  });

  it("reports a malformed entry and still reads the rest of the block", () => {
    const { layer: parsed, warnings } = parseConventionsLayer(
      layer(
        "  filenames:\n    unique: maybe\n    severity: loud\n    case: lower\n" +
          "  placement:\n    allowed_types: { a: b }\n    file_types: [md, 'a/b', .Canvas]\n    severity: block",
      ),
      "SCHEMA.md",
    );
    expect(parsed?.filenameUnique).toBeUndefined();
    expect(parsed?.allowedTypes).toBeUndefined();
    expect(parsed?.fileTypes).toEqual(["md", "canvas"]);
    expect(parsed?.placementSeverity).toBe("block");
    expect(warnings).toEqual([
      "`conventions.filenames.case` is not supported yet; ignored",
      "`conventions.filenames.unique` must be true or false; ignored",
      "`conventions.filenames.severity` must be warn or block, or a map of pattern/unique to one; dropped",
      "placement.allowed_types must be a list of values; ignored",
      'placement.file_types: "a/b" is not a file extension; dropped',
    ]);
  });

  it("filenames that is not a map is ignored with a warning", () => {
    const { layer: parsed, warnings } = parseConventionsLayer(
      layer("  filenames: [a, b]"),
      "SCHEMA.md",
    );
    expect(parsed?.filenamePatterns).toBeUndefined();
    expect(warnings).toEqual(["`conventions.filenames` must be a map; ignored"]);
  });
});

/** The codes checkNote reports for `name` in a folder whose layer sets `pattern` (YAML source). */
async function codesFor(pattern: string, names: string[]): Promise<Record<string, string[]>> {
  return withVault(
    { files: { "F/SCHEMA.md": layer(`  filenames:\n    pattern: ${pattern}`) } },
    async (v) => {
      const scope = { root: v.root, vaultId: v.id, acl: undefined, grantedScopes: ["*"] };
      const eff = resolveConventions(scope, "F/x.md");
      return Object.fromEntries(
        names.map((n) => [n, checkNote(eff, `F/${n}`, null).map((w) => w.code)]),
      );
    },
  );
}
const BAD = ["filename_pattern"];

describe("which names a pattern accepts", () => {
  it("matches the whole file name: digits, classes, counts and an escaped dot", async () => {
    expect(
      await codesFor(DATED, [
        "2026-01-05 standup.md",
        "2026-1-5 standup.md",
        "2026-01-05 Standup.md",
        "x2026-01-05 standup.md",
        "2026-01-05 stand.up.md",
      ]),
    ).toEqual({
      "2026-01-05 standup.md": [],
      "2026-1-5 standup.md": BAD,
      "2026-01-05 Standup.md": BAD,
      "x2026-01-05 standup.md": BAD,
      "2026-01-05 stand.up.md": BAD,
    });
  });

  it("is anchored without ^ and $, and a negated class bans characters and bounds the length", async () => {
    expect(
      await codesFor("'[^ _]{1,12}\\.md'", ["short.md", "has space.md", "far-too-long-a-name.md"]),
    ).toEqual({ "short.md": [], "has space.md": BAD, "far-too-long-a-name.md": BAD });
  });

  it("a list accepts a name any one pattern matches", async () => {
    expect(
      await codesFor("['^meeting-.*\\.md$', '^README\\.md$']", [
        "meeting-q3.md",
        "README.md",
        "notes.md",
      ]),
    ).toEqual({ "meeting-q3.md": [], "README.md": [], "notes.md": BAD });
  });

  it("counts characters, not UTF-16 units, and compares names NFC-normalised", async () => {
    expect(
      await codesFor("'^.{3}\\.md$'", ["日本語.md", "😀😀😀.md", "ééé.md", "abcd.md"]),
    ).toEqual({
      "日本語.md": [],
      "😀😀😀.md": [],
      "ééé.md": [],
      "abcd.md": BAD,
    });
  });

  it("answers in linear time on a pattern that makes a backtracking engine explode", async () => {
    const started = performance.now();
    const name = `${"a".repeat(200)}.md`;
    const got = await codesFor(`'^${"a*".repeat(30)}b\\.md$'`, [name]);
    expect(got[name]).toEqual(BAD);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("never judges SCHEMA.md or a file that is not a note", async () => {
    expect(await codesFor("'^[a-z]+\\.md$'", ["SCHEMA.md", "Diagram.canvas"])).toEqual({
      "SCHEMA.md": [],
      "Diagram.canvas": [],
    });
  });
});

const ROOT = layer(
  `  filenames:\n    pattern: ${DATED}\n    unique: true\n    severity: block\n` +
    "  placement:\n    allowed_types: [meeting, idea]\n    file_types: [md]",
);
const FILES = {
  "SCHEMA.md": ROOT,
  "Narrow/SCHEMA.md": layer(
    "  filenames:\n    pattern: '^n-.*$'\n    severity: { pattern: warn }\n  placement:\n    allowed_types: [meeting]",
  ),
  "Free/SCHEMA.md": layer(
    "  filenames:\n    pattern: null\n    unique: false\n  placement:\n    allowed_types: []\n    file_types: null",
  ),
};

describe("inheritance and get_conventions", () => {
  it("the nearest layer replaces a rule, and each rule names the layer that set it", async () => {
    await withVault({ files: FILES }, async (v) => {
      const r = await v.call("get_conventions", { vault: "test", path: "Narrow/a.md" });
      expect(r.ok && (r.data as { effective: unknown }).effective).toMatchObject({
        filenames: {
          pattern: { values: ["^n-.*$"], source: "Narrow/SCHEMA.md" },
          unique: { value: true, source: "SCHEMA.md" },
          severity: {
            "*": { value: "block", source: "SCHEMA.md" },
            pattern: { value: "warn", source: "Narrow/SCHEMA.md" },
          },
        },
        placement: {
          allowed_types: { values: ["meeting"], source: "Narrow/SCHEMA.md" },
          file_types: { values: ["md"], source: "SCHEMA.md" },
        },
      });
    });
  });

  it("null, [] and false remove an inherited rule; concise output drops the sources", async () => {
    await withVault({ files: FILES }, async (v) => {
      const free = await v.call("get_conventions", { vault: "test", path: "Free" });
      const eff = (free.ok ? free.data : {}) as { effective: Record<string, any> };
      expect(eff.effective.filenames).toEqual({
        severity: { "*": { value: "block", source: "SCHEMA.md" } },
      });
      expect(eff.effective.placement).toBeUndefined();
      const root = await v.call("get_conventions", { vault: "test", response_format: "concise" });
      expect(root.ok && (root.data as { effective: unknown }).effective).toMatchObject({
        filenames: {
          pattern: { values: [DATED.slice(1, -1)] },
          unique: { value: true },
          severity: { "*": { value: "block" } },
        },
        placement: { types: {}, allowed_types: { values: ["meeting", "idea"] } },
      });
    });
  });

  it("each rule reports at its own level: a per-rule level beats the default", async () => {
    await withVault({ files: FILES }, async (v) => {
      const scope = { root: v.root, vaultId: v.id, acl: undefined, grantedScopes: ["*"] };
      const eff = resolveConventions(scope, "Narrow/a.md");
      const got = checkNote(eff, "Narrow/a.md", { type: "idea" }, () => "Other/a.md");
      expect(got.map((w) => [w.code, w.level, w.source])).toEqual([
        ["filename_pattern", "warn", "Narrow/SCHEMA.md"],
        ["filename_not_unique", "block", "SCHEMA.md"],
        ["type_not_allowed_here", "warn", "Narrow/SCHEMA.md"],
      ]);
      // A note with no type is not assessed by allowed_types, and no name lookup means no unique verdict.
      expect(checkNote(eff, "Narrow/n-ok.md", null)).toEqual([]);
    });
  });
});

describe("lint_wiki sweeps the naming rules", () => {
  it("proposes a rename for a bad name, and names both notes of a shared name vault-wide", async () => {
    const hh = makeWikiHarness({
      files: {
        "SCHEMA.md": layer("  filenames:\n    pattern: '^[a-z-]+\\.md$'\n    unique: true"),
        "wiki/Bad Name.md": "x\n",
        "wiki/dup.md": "x\n",
        "notes/Dup.md": "x\n",
        "wiki/fine.md": "x\n",
      },
    });
    const d = (await hh.data("lint_wiki", { checks: ["conventions"], folder: "wiki" })) as {
      proposals: { kind: string; subject: string; tool: string; evidence: { warnings: any[] } }[];
    };
    const found = Object.fromEntries(
      d.proposals
        .filter((p) => p.kind === "conventions")
        .map((p) => [p.subject, [p.tool, ...p.evidence.warnings.map((w) => w.code)]]),
    );
    expect(found).toEqual({
      "wiki/Bad Name.md": ["move_note", "filename_pattern"],
      "wiki/dup.md": ["move_note", "filename_not_unique"],
    });
  });
});
