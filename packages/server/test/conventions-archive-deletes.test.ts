// The archive-instead-of-delete rule of a conventions layer (`deletes.archive_to`, GH #1331): how the
// block is parsed and inherited, where get_conventions shows it, and what delete_note does under it.
// At `block` the delete is refused before any confirmation is asked for and the refusal names the
// move to make; at `warn` the confirmed delete lands and carries the warning. A vault without the
// rule, a folder outside it, and the archive folder itself delete exactly as before.
import { randomBytes } from "node:crypto";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { CapabilityCache, createBridgeClient, fakeBridgeTransport } from "../src/bridge";
import { parseConventionsLayer } from "../src/conventions/parse";
import type { ToolRegistry } from "../src/mcp/registry";
import { registerM4Tools } from "../src/tools/m4";
import type { VaultRegistry } from "../src/vault/registry";
import { CHECKED, confirmedCall, expectClean, withVault } from "./conventions-helpers";
import type { TestVault, TestVaultOptions } from "./m1-helpers";

type Level = "warn" | "block";
const CODE = "delete_not_archived";
const NOTE = "projects/n.md";
const layer = (body: string): string => `---\nconventions:\n  version: 1\n${body}\n---\n# rules\n`;
const deletes = (body: string): string => layer(`  deletes:\n${body}`);
const RULE = (level: Level, folder = "Archive"): string =>
  deletes(`    archive_to: ${folder}\n    severity: ${level}`);
const parse = (text: string) => parseConventionsLayer(text, "SCHEMA.md");

interface Flag {
  path: string;
  code: string;
  level: string;
  source: string;
  message: string;
}
const codeOf = (r: ToolResult): string => (r.ok ? "ok" : r.error.code);
const flagsOf = (r: ToolResult): Flag[] => {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return (r.data as { conventions?: { warnings?: Flag[] } }).conventions?.warnings ?? [];
};
const vault = (
  files: Record<string, string>,
  body: (v: TestVault) => Promise<void>,
  opts: TestVaultOptions = {},
) => withVault({ ...CHECKED, ...opts, files }, body);
const del = (v: TestVault, path = NOTE, extra: Record<string, unknown> = {}) =>
  v.call("delete_note", { vault: "test", path, ...extra });
const confirmedDel = (v: TestVault, path = NOTE) =>
  confirmedCall(v, "delete_note", { vault: "test", path });
/** The delete as it was before the rule existed: a confirmation is asked for, then a clean delete. */
async function deletesAsBefore(v: TestVault, path = NOTE): Promise<void> {
  expect(codeOf(await del(v, path))).toBe("elicit_required");
  expect(v.exists(path)).toBe(true);
  expectClean(await confirmedDel(v, path));
  expect(v.exists(path)).toBe(false);
}

describe("parsing the delete rule", () => {
  it("reads the archive folder, normalised, and one level for the group", () => {
    const { layer: parsed, warnings } = parse(
      deletes("    archive_to: Archive/2026/\n    severity: Block"),
    );
    expect(warnings).toEqual([]);
    expect(parsed).toMatchObject({
      deleteArchive: "Archive/2026",
      deleteSeverity: { "*": "block" },
    });
  });

  it("reads a level named per rule", () => {
    const { layer: parsed, warnings } = parse(
      deletes("    archive_to: Archive\n    severity: { archive_to: warn }"),
    );
    expect(warnings).toEqual([]);
    expect(parsed?.deleteSeverity).toEqual({ archive_to: "warn" });
  });

  it("refuses a folder no note could be moved into", () => {
    // move_note refuses to create these names, so a rule naming one could never be followed.
    for (const folder of ['"Old: 2026"', "Archive/CON", '"Archive/done."', '"Arch#ive"']) {
      const { layer: parsed, warnings } = parse(deletes(`    archive_to: ${folder}`));
      expect(parsed).not.toHaveProperty("deleteArchive");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("`conventions.deletes.archive_to`");
    }
  });
  it("reports each bad value and still applies the rest of the layer", () => {
    const { layer: parsed, warnings } = parse(
      deletes(
        "    archive_to: ../outside\n    trash: true\n    severity: loud\n" +
          "  frontmatter:\n    required: [type]",
      ),
    );
    expect(warnings).toEqual([
      "`conventions.deletes.trash` is not supported yet; ignored",
      "`conventions.deletes.archive_to` must be a folder path inside the vault that a note can be moved into; ignored",
      "`conventions.deletes.severity` must be warn or block, or a map of archive_to to one; dropped",
    ]);
    expect(parsed?.required).toEqual(["type"]);
    expect(parsed).not.toHaveProperty("deleteArchive");
    expect(parsed).not.toHaveProperty("deleteSeverity");
  });

  it("refuses the vault root, a list and a map as the archive folder", () => {
    for (const bad of ['"/"', '"."', "[a, b]", "{ to: a }", "true"]) {
      const { layer: parsed, warnings } = parse(deletes(`    archive_to: ${bad}`));
      expect(warnings).toEqual([
        "`conventions.deletes.archive_to` must be a folder path inside the vault that a note can be moved into; ignored",
      ]);
      expect(parsed).not.toHaveProperty("deleteArchive");
    }
  });

  it("deletes that is not a map is ignored with a warning", () => {
    const { layer: parsed, warnings } = parse(layer("  deletes: Archive"));
    expect(warnings).toEqual(["`conventions.deletes` must be a map; ignored"]);
    expect(parsed).not.toHaveProperty("deleteArchive");
  });

  it("false and null are the markers that turn an inherited rule off", () => {
    const off = parse(deletes("    archive_to: false\n    severity: null"));
    expect(off.warnings).toEqual([]);
    expect(off.layer).toMatchObject({ deleteArchive: null, deleteSeverity: { "*": null } });
    expect(parse(deletes("    archive_to: null")).layer?.deleteArchive).toBeNull();
  });
});

const TREE = {
  "SCHEMA.md": RULE("block"),
  "Soft/SCHEMA.md": deletes("    severity: { archive_to: warn }"),
  "Free/SCHEMA.md": deletes("    archive_to: false\n    severity: null"),
  "Other/SCHEMA.md": deletes("    archive_to: Other/old"),
};
/** The `deletes` group get_conventions shows for `input` (a path, a response format). */
async function shown(v: TestVault, input: Record<string, unknown>): Promise<unknown> {
  const r = await v.call("get_conventions", { vault: "test", ...input });
  return r.ok ? (r.data as { effective: { deletes?: unknown } }).effective.deletes : r.error.code;
}

describe("inheritance and get_conventions", () => {
  it("shows the rule with the layer that set it, and a child's level beside the parent's", async () => {
    await withVault({ files: TREE }, async (v) => {
      expect(await shown(v, { path: "Soft/a.md" })).toEqual({
        archive_to: { value: "Archive", source: "SCHEMA.md" },
        severity: {
          "*": { value: "block", source: "SCHEMA.md" },
          archive_to: { value: "warn", source: "Soft/SCHEMA.md" },
        },
      });
      expect(await shown(v, { path: "Other" })).toMatchObject({
        archive_to: { value: "Other/old", source: "Other/SCHEMA.md" },
      });
    });
  });

  it("a child turns the rule off; concise output drops the sources", async () => {
    await withVault({ files: TREE }, async (v) => {
      expect(await shown(v, { path: "Free" })).toBeUndefined();
      expect(await shown(v, { response_format: "concise" })).toEqual({
        archive_to: { value: "Archive" },
        severity: { "*": { value: "block" } },
      });
    });
  });

  it("a vault whose layers do not set the rule has no deletes key", async () => {
    const files = { "SCHEMA.md": layer("  frontmatter:\n    required: [type]") };
    await withVault({ files }, async (v) => {
      expect(await shown(v, { path: "a.md" })).toBeUndefined();
    });
  });
});

describe("delete_note under a block rule", () => {
  const files = { "projects/SCHEMA.md": RULE("block"), [NOTE]: "keep me\n" };

  it("is refused before any confirmation is asked for, and names the move to make", async () => {
    await vault(files, async (v) => {
      const r = await del(v);
      expect(codeOf(r)).toBe("convention_blocked");
      if (r.ok) return;
      expect(r.error.message).toContain("move_note");
      expect(r.error.message).toContain("Archive/n.md");
      expect(r.error.message).toContain("no confirmation was asked for");
      const details = r.error.details as { path: string; violations: Flag[] };
      expect(details.path).toBe(NOTE);
      expect(details.violations).toEqual([
        expect.objectContaining({
          code: CODE,
          level: "block",
          path: NOTE,
          source: "projects/SCHEMA.md",
        }),
      ]);
      expect(details.violations[0]?.message).toContain("Archive/n.md");
      expect(v.read(NOTE)).toBe("keep me\n");
    });
  });

  it("is refused the same way for a permanent delete, and the move it names then works", async () => {
    await vault(files, async (v) => {
      expect(codeOf(await del(v, NOTE, { permanent: true }))).toBe("convention_blocked");
      const moved = await confirmedCall(v, "move_note", {
        vault: "test",
        from: NOTE,
        to: "Archive/n.md",
      });
      expect(codeOf(moved)).toBe("ok");
      expect(v.read("Archive/n.md")).toBe("keep me\n");
    });
  });

  it("leaves a folder outside the rule, and the archive folder itself, as they were", async () => {
    const tree = {
      "projects/SCHEMA.md": RULE("block", "projects/old"),
      "projects/old/n.md": "archived\n",
      "elsewhere/n.md": "free\n",
    };
    await vault(tree, async (v) => {
      for (const path of ["projects/old/n.md", "elsewhere/n.md"]) await deletesAsBefore(v, path);
    });
  });

  it("does not answer a caller who may not delete there, nor one who cannot read the layer", async () => {
    const noDelete = { acl: { readPaths: ["**"], writePaths: ["**"], deletePaths: ["open/**"] } };
    await vault(
      files,
      async (v) => {
        const r = await confirmedDel(v);
        expect(codeOf(r)).not.toBe("convention_blocked");
        expect(codeOf(r)).not.toBe("ok");
        expect(JSON.stringify(r)).not.toContain("Archive");
      },
      noDelete,
    );
    const blind = { acl: { readPaths: ["open/**"], writePaths: ["**"], deletePaths: ["**"] } };
    await vault(files, (v) => deletesAsBefore(v), blind);
  });
});

/** The M4 tools over a fake companion whose live session has `path` open. */
const withActive = (path: string): TestVaultOptions => ({
  registerTools: (registry: ToolRegistry, vaultRegistry: VaultRegistry) => {
    const routes = {
      "GET /obsidian-tc/v1/files/active": { body: { ok: true, result: { path, extension: "md" } } },
    };
    const capabilities = new CapabilityCache();
    capabilities.set("test", { companion: "reachable", plugins: {} });
    const client = createBridgeClient({
      baseUrl: "http://127.0.0.1:27124",
      apiKey: randomBytes(8).toString("hex"),
      fetchFn: fakeBridgeTransport({ routes }),
    });
    registerM4Tools(registry, { vaultRegistry, capabilities, bridgeFor: () => client });
  },
});

describe("delete_active_file under the rule", () => {
  const activeDel = (v: TestVault) => v.call("delete_active_file", { vault: "test" });

  it("is refused at block for the note the session has open, before any confirmation", async () => {
    const files = { "projects/SCHEMA.md": RULE("block"), [NOTE]: "keep me\n" };
    await vault(
      files,
      async (v) => {
        const r = await activeDel(v);
        expect(codeOf(r)).toBe("convention_blocked");
        expect(r.ok ? "" : r.error.message).toContain("Archive/n.md");
        expect(v.read(NOTE)).toBe("keep me\n");
      },
      withActive(NOTE),
    );
  });

  it("asks for confirmation as before when the open note is outside the rule", async () => {
    const files = { "projects/SCHEMA.md": RULE("block"), "elsewhere/n.md": "free\n" };
    await vault(
      files,
      async (v) => expect(codeOf(await activeDel(v))).toBe("elicit_required"),
      withActive("elsewhere/n.md"),
    );
  });
});

describe("delete_note under a warn rule", () => {
  it("still asks for confirmation, then deletes and carries the warning", async () => {
    await vault({ "SCHEMA.md": RULE("warn"), [NOTE]: "bye\n" }, async (v) => {
      expect(codeOf(await del(v))).toBe("elicit_required");
      expect(v.exists(NOTE)).toBe(true);
      const flags = flagsOf(await confirmedDel(v));
      expect(flags).toEqual([
        expect.objectContaining({ code: CODE, level: "warn", path: NOTE, source: "SCHEMA.md" }),
      ]);
      expect(flags[0]?.message).toContain("Archive/n.md");
      expect(v.exists(NOTE)).toBe(false);
    });
  });

  it("a rule with no level set warns", async () => {
    const files = { "SCHEMA.md": deletes("    archive_to: Archive"), [NOTE]: "bye\n" };
    await vault(files, async (v) => {
      expect(flagsOf(await confirmedDel(v))).toEqual([
        expect.objectContaining({ code: CODE, level: "warn" }),
      ]);
    });
  });
});

describe("delete_note without the rule", () => {
  const VAULTS: { name: string; files: Record<string, string> }[] = [
    {
      name: "other conventions",
      files: { "SCHEMA.md": layer("  frontmatter:\n    required: [type]") },
    },
    { name: "no SCHEMA.md at all", files: {} },
  ];

  it.each(VAULTS)("asks for confirmation and deletes cleanly in a vault with $name", async (c) => {
    await vault({ ...c.files, [NOTE]: "x\n" }, (v) => deletesAsBefore(v));
  });
});
