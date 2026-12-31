// Obsidian's bookmarks.json and workspaces.json sit in the hard-denied `.obsidian` folder. Only the
// bookmark and workspace tools may reach them, each only its own file: every other route (note,
// attachment and bulk tools, resources) gets the refusal it gets for any other `.obsidian` file.
import { readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import { issueElicitToken } from "../src/elicit";
import { LEDGER_PATH } from "../src/ledger/line";
import type { CallerContext } from "../src/mcp/registry";
import { canReadResourceUri } from "../src/mcp/resources";
import { registerM3Tools } from "../src/tools/m3";
import { buildBulkTools } from "../src/tools/m6/bulk-tools";
import { callerCanReadVaultPath, enforcePathAcl } from "../src/vault/acl-path";
import { makeTestVault, type TestVault, type TestVaultOptions } from "./m1-helpers";

const BOOKMARKS = ".obsidian/bookmarks.json";
const WORKSPACES = ".obsidian/workspaces.json";
const FILES: Record<string, string> = {
  [BOOKMARKS]: JSON.stringify({ items: [{ type: "file", path: "a.md", title: "Private title" }] }),
  [WORKSPACES]: JSON.stringify({ workspaces: { main: { id: "m" } }, active: "main" }),
  [LEDGER_PATH]: '{"v":1}\n',
  "a.md": "# A\n",
  "pic.png": "png",
};
/** An open vault, and one whose whitelists name the folder: neither may open the control files. */
const ACLS: Array<[string, TestVaultOptions["acl"]]> = [
  ["no whitelist", {}],
  ["a whitelist naming .obsidian", { readPaths: ["**"], writePaths: ["**"], deletePaths: ["**"] }],
];

let v: TestVault;

function open(over: TestVaultOptions = {}): TestVault {
  return makeTestVault({
    files: FILES,
    registerTools: (registry, vaultRegistry) => {
      registerM3Tools(registry, { vaultRegistry });
      const bulk = { vaultRegistry, throttle: { maxConcurrentWritesPerVault: 4 } };
      for (const tool of buildBulkTools(bulk as never)) registry.register(tool);
    },
    ...over,
  });
}

/** Dispatch, and give the human confirmation when asked, so only the ACL can refuse the call. */
async function confirmed(
  name: string,
  args: Record<string, unknown>,
  over: Partial<CallerContext> = {},
) {
  const input = { vault: "test", ...args };
  const first = await v.registry.dispatch(name, input, v.ctx(over));
  if (first.ok || first.error.code !== "elicit_required") return first;
  const elicitToken = issueElicitToken(v.db, {
    vaultId: v.id,
    toolName: name,
    argsHash: String(first.error.details?.args_hash),
    caller: "test",
  });
  return v.registry.dispatch(name, input, v.ctx({ elicitToken, ...over }));
}

const outcome = (r: ToolResult): string => (r.ok ? "ALLOWED" : r.error.code);

/** [tool, input naming the control file], for every generic route that takes a vault path. */
function genericCalls(path: string): Array<[string, Record<string, unknown>]> {
  return [
    ["read_note", { path }],
    ["read_notes", { paths: [path] }],
    ["write_note", { path, content: "{}", mode: "overwrite" }],
    ["append_note", { path, content: "x" }],
    [
      "patch_note",
      { path, operation: "replace_text", old_string: FILES[path] ?? "x", new_string: "x" },
    ],
    ["update_frontmatter", { path, operation: "set", key: "a", value: 1 }],
    ["delete_note", { path }],
    ["delete_note", { path, permanent: true }],
    ["move_note", { from: path, to: "stolen.md" }],
    ["move_note", { from: "a.md", to: path, overwrite: true }],
    ["copy_note", { from: path, to: "stolen.md" }],
    ["copy_note", { from: "a.md", to: path, overwrite: true }],
    ["get_attachment", { path }],
    ["move_attachment", { from: "pic.png", to: path, overwrite: true }],
    ["bulk_move_notes", { moves: [{ from: path, to: "stolen.md" }], dry_run: false }],
    ["bulk_create_notes", { items: [{ path, content: "{}", mode: "overwrite" }] }],
  ];
}

afterEach(() => v?.cleanup());

// A tool outside this list that wants a control file must be added here on purpose. Naming the grant
// in its pathAcl is the only way in: dispatch refuses the path when the declaration lacks it.
it("only the bookmark and workspace tools name a control-file grant", () => {
  const src = join(import.meta.dirname, "..", "src");
  const users = (readdirSync(src, { recursive: true }) as string[])
    .filter(
      (f) =>
        f.endsWith(".ts") && /controlFile|CONTROL_FILES/.test(readFileSync(join(src, f), "utf8")),
    )
    .map((f) => f.replaceAll("\\", "/"));
  expect(users.sort()).toEqual([
    "acl.ts",
    "mcp/registry/policy-gates.ts",
    "tools/m3/bookmark-tools.ts",
    "tools/m3/workspace-tools.ts",
    "vault/acl-path.ts",
    "vault/cas.ts",
  ]);
});

describe.each(ACLS)("generic tools and the control files, %s", (_label, acl) => {
  it.each([BOOKMARKS, WORKSPACES])("refuse every generic call on %s", async (path) => {
    const got: string[] = [];
    for (const [tool, args] of genericCalls(path)) {
      v = open({ acl });
      const code = outcome(await confirmed(tool, args));
      const intact = v.exists(path) && v.read(path) === FILES[path];
      got.push(
        `${tool} ${code}${intact ? "" : ", FILE CHANGED"}${v.exists("stolen.md") ? ", COPIED OUT" : ""}`,
      );
      v.cleanup();
    }
    expect(got).toEqual(genericCalls(path).map(([tool]) => `${tool} acl_denied`));
  });

  it.each([BOOKMARKS, WORKSPACES])("refuse the resource URI of %s", (path) => {
    v = open({ acl });
    const uri = `reliquary-tc://test/${path}`;
    const aclFor = v.registry.aclFor.bind(v.registry);
    expect(canReadResourceUri(v.vaultRegistry, v.ctx(), uri, aclFor)).toBeNull();
    expect(
      canReadResourceUri(v.vaultRegistry, v.ctx(), "reliquary-tc://test/a.md", aclFor),
    ).not.toBeNull();
  });
});

describe.each(ACLS)("the tools and the vault's ledger, %s", (_label, acl) => {
  const READS = ["read_note", "read_notes", "copy_note", "get_attachment"];
  const writes = (path: string) =>
    genericCalls(path).filter(([tool, args]) => !READS.includes(tool) || args.to === path);

  it.each([LEDGER_PATH, LEDGER_PATH.toUpperCase()])(
    "refuse every call that changes %s and allow reading the ledger",
    async (path) => {
      v = open({ acl });
      const got: string[] = [];
      for (const [tool, args] of writes(path)) {
        got.push(`${tool} ${outcome(await confirmed(tool, args))}`);
      }
      expect(got).toEqual(writes(path).map(([tool]) => `${tool} acl_denied`));
      expect(v.read(LEDGER_PATH)).toBe(FILES[LEDGER_PATH]);
      expect(outcome(await confirmed("read_note", { path: LEDGER_PATH }))).toBe("ALLOWED");
    },
  );
});

describe("the place of a ledger that is not there yet", () => {
  // The server refuses to write the ledger when something else has its name or its folder's name.
  const TAKEN = [".reliquary", `${LEDGER_PATH}/x.md`];
  const INNER = [LEDGER_PATH, ...TAKEN].map((path) => `team/${path}`);
  const bare = () => open({ files: { "a.md": FILES["a.md"] ?? "", "pic.png": "png" } });

  it.each([...TAKEN, ...INNER, `${LEDGER_PATH.toUpperCase()}/x.md`])(
    "is not taken by a tool that writes %s",
    async (path) => {
      v = bare();
      const calls = genericCalls(path).filter(([, args]) => "content" in args || args.to === path);
      const got: string[] = [];
      for (const [tool, args] of calls) got.push(`${tool} ${outcome(await confirmed(tool, args))}`);
      expect(got).toEqual(calls.map(([tool]) => `${tool} acl_denied`));
      expect(readdirSync(v.root).sort()).toEqual(["a.md", "pic.png"]);
    },
  );

  it.each([
    ".reliquary/other.md",
    `${LEDGER_PATH}.bak`,
    "team/.reliquary/other.md",
    ".reliquary.md",
  ])("leaves %s to the tools", async (path) => {
    v = bare();
    const write = { path, content: "x", mode: "create" };
    expect(outcome(await confirmed("write_note", write))).toBe("ALLOWED");
    expect(outcome(await confirmed("delete_note", { path }))).toBe("ALLOWED");
  });
});

describe("the ledger rule and the rest of the path check", () => {
  const details = expect.objectContaining({ reason: "ledger_file" });
  const RESERVED = { code: "acl_denied", details };

  it("holds for a caller without an ACL, which can still read the ledger", async () => {
    v = open();
    const bare = { acl: undefined };
    const write = { path: LEDGER_PATH, content: "{}", mode: "overwrite" };
    expect(await confirmed("write_note", write, bare)).toMatchObject({ error: RESERVED });
    expect(v.read(LEDGER_PATH)).toBe(FILES[LEDGER_PATH]);
    expect(outcome(await confirmed("read_note", { path: LEDGER_PATH }, bare))).toBe("ALLOWED");
  });

  it("judges the name as written, also when the folder is a link", () => {
    v = open({
      files: { "notes/a.md": "# A\n" },
      setup: (root) => symlinkSync(join(root, "notes"), join(root, ".reliquary"), "junction"),
    });
    const check = (path: string) => () => enforcePathAcl(v.acl, "write", path, v.root, ["*"]);
    expect(check(LEDGER_PATH)).toThrow(expect.objectContaining(RESERVED));
    expect(check("notes/ledger.jsonl")).not.toThrow();
  });

  it("names its own reason, whatever the whitelists say", async () => {
    for (const writePaths of [["**"], ["notes/**"]]) {
      v = open({ acl: { writePaths } });
      const r = await confirmed("append_note", { path: LEDGER_PATH, content: "x" });
      expect(r).toMatchObject({ error: RESERVED });
      if (!r.ok) expect(r.error.message).not.toContain("whitelist");
      v.cleanup();
    }
  });
});

describe("other ways to reach a control file", () => {
  it("refuses a folder alias that leads to it, in the ACL and not only in the safe open", () => {
    v = open({
      setup: (root) => symlinkSync(join(root, ".obsidian"), join(root, "cfg"), "junction"),
    });
    expect(callerCanReadVaultPath(v.acl, ["*"], v.root, "cfg/bookmarks.json")).toBe(false);
  });

  it("refuses the handler's own check too, when dispatch declares nothing", async () => {
    v = open({ handlerAclOnly: true });
    for (const [tool, args] of [
      ["read_note", { path: BOOKMARKS }],
      ["delete_note", { path: WORKSPACES }],
    ] as const) {
      const r = await confirmed(tool, args);
      expect(outcome(r)).toBe("acl_denied");
    }
    expect(v.read(WORKSPACES)).toBe(FILES[WORKSPACES]);
  });
});

/** The six tools that own the two files, each with a call that succeeds. */
const OWNERS: Array<[string, Record<string, unknown>, string]> = [
  ["list_bookmarks", {}, "read:bookmarks"],
  ["add_bookmark", { bookmark: { type: "file", path: "b.md" } }, "write:bookmarks"],
  ["remove_bookmark", { match: { path: "a.md" } }, "delete:bookmarks"],
  ["list_workspaces", {}, "read:workspaces"],
  ["open_workspace", { name: "main" }, "write:workspaces"],
  ["save_workspace", { name: "main", layout: { id: "n" }, overwrite: true }, "write:workspaces"],
];

describe("the bookmark and workspace tools", () => {
  it.each(OWNERS)("%s still works, through dispatch and handler checks", async (tool, args) => {
    for (const handlerAclOnly of [false, true]) {
      v = open({ handlerAclOnly });
      const r = await confirmed(tool, args);
      expect(r.ok ? "ok" : r.error).toBe("ok");
      if (!handlerAclOnly) v.cleanup();
    }
  });

  it.each(OWNERS)("%s still obeys the whitelists and the read-only switch", async (tool, args) => {
    const only = ["notes/**"];
    v = open({ acl: { readPaths: only, writePaths: only, deletePaths: only } });
    const r = await confirmed(tool, args);
    expect(outcome(r)).toBe("acl_denied");
    v.cleanup();
    v = open({ acl: { readOnly: true } });
    const ro = await confirmed(tool, args);
    expect(ro.ok).toBe(tool.startsWith("list_"));
  });

  it.each(OWNERS)("%s needs its own scope, not a notes scope", async (tool, args, scope) => {
    v = open();
    const notes = new Set(["read:notes", "write:notes", "delete:notes"]);
    const r = await confirmed(tool, args, { grantedScopes: notes });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r.error)).toContain(scope);
    expect(v.read(BOOKMARKS)).toBe(FILES[BOOKMARKS]);
    expect(v.read(WORKSPACES)).toBe(FILES[WORKSPACES]);
  });

  it("accepts a matching prev_hash and refuses a stale one", async () => {
    v = open();
    const list = await confirmed("list_bookmarks", {});
    const prev_hash = (list as { data: { content_hash: string } }).data.content_hash;
    const add = { bookmark: { type: "file", path: "c.md" }, prev_hash };
    expect((await confirmed("add_bookmark", add)).ok).toBe(true);
    const stale = await confirmed("add_bookmark", add);
    expect(outcome(stale)).toBe("concurrent_modification");
  });
});
