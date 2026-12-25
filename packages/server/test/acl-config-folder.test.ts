// Obsidian lets a user move the config folder to any other top-level dot-folder, and to more than
// one. Each holds what `.obsidian` holds (plugin data.json files with API keys), so the hard
// default-deny covers them too, for every operation and for every reader of the ACL.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import { makeIndexReadable } from "../src/acl";
import { idempotencyAuthorization } from "../src/mcp/registry/idempotency-authorization";
import { canReadResourceUri } from "../src/mcp/resources";
import { buildAcls, buildLiveAcls } from "../src/runtime/acl-build";
import { registerM3Tools } from "../src/tools/m3";
import { defaultDeniedUnderEitherName, evaluatePathAcl } from "../src/vault/acl-path";
import { readableRel, readEnumerationUnrestricted } from "../src/vault/acl-read-filter";
import { detectFsCaseSensitivity } from "../src/vault/case-sensitivity";
import { controlFoldersOf, denyInCopy, SNAPSHOT_MAX_AGE_MS } from "../src/vault/control-folders";
import { VaultRegistry } from "../src/vault/registry";
import { stageSandbox } from "../src/workspace/rerun";
import { makeTestVault, type TestVault, type TestVaultOptions } from "./m1-helpers";
import { makeM4Vault } from "./m4-helpers";

const PLUGIN_DATA = "plugins/p/data.json";
const WORK = `.obsidian-work/${PLUGIN_DATA}`;
const OPEN = { readOnly: false, defaultScopes: [], rules: [] };
const FILES: Record<string, string> = {
  ".obsidian-work/app.json": "{}",
  [WORK]: '{"key":"plugin value"}',
  "a.md": "# A\n",
  "pic.png": "png",
};

let v: TestVault;
afterEach(() => v?.cleanup());

const open = (over: TestVaultOptions = {}): TestVault => {
  v = makeTestVault({
    files: FILES,
    registerTools: (registry, vaultRegistry) => registerM3Tools(registry, { vaultRegistry }),
    ...over,
  });
  return v;
};
/** Long enough for the next check to look at the disk again. */
const nextLook = () => new Promise((r) => setTimeout(r, SNAPSHOT_MAX_AGE_MS + 50));
const outcome = (r: ToolResult): string => (r.ok ? "ALLOWED" : r.error.code);
const call = async (name: string, args: Record<string, unknown>, scopes = ["*"]) =>
  outcome(await v.call(name, { vault: "test", ...args }, { grantedScopes: new Set(scopes) }));

/** The answer of every reader of the ACL for one path; they must never differ. */
function verdicts(path: string): Record<string, boolean> {
  return {
    evaluate: evaluatePathAcl(v.acl, "read", path).allowed,
    filter: readableRel(v.acl, path, ["*"]),
    index: makeIndexReadable(v.acl, new Map())(v.id)(path),
  };
}
const DENIED = { evaluate: false, filter: false, index: false };
const ALLOWED = { evaluate: true, filter: true, index: true };

describe("a renamed config folder, through the tools", () => {
  const calls: Array<[string, Record<string, unknown>]> = [
    ["read_note", { path: WORK }],
    ["write_note", { path: WORK, content: "{}", mode: "overwrite" }],
    ["append_note", { path: WORK, content: "x" }],
    ["delete_note", { path: WORK }],
    ["move_note", { from: WORK, to: "out.md" }],
    ["copy_note", { from: "a.md", to: ".obsidian-work/new.md" }],
    ["get_attachment", { path: WORK }],
    ["write_attachment", { path: ".obsidian-work/x.png", content: "aGk=" }],
    ["move_attachment", { from: "pic.png", to: ".obsidian-work/pic.png" }],
  ];

  it("refuses a caller that holds only read:notes", async () => {
    open();
    expect(await call("read_note", { path: WORK }, ["read:notes"])).toBe("acl_denied");
    expect(await call("read_note", { path: "a.md" }, ["read:notes"])).toBe("ALLOWED");
  });

  it.each(calls)("refuses %s, whatever the whitelists say", async (tool, args) => {
    for (const acl of [{}, { readPaths: ["**"], writePaths: ["**"], deletePaths: ["**"] }]) {
      open({ acl });
      expect(await call(tool, args)).toBe("acl_denied");
      expect(v.read(WORK)).toBe(FILES[WORK]);
      v.cleanup();
    }
  });

  it("refuses the resource URI", () => {
    open();
    const uri = `reliquary-tc://test/${WORK}`;
    const aclFor = v.registry.aclFor.bind(v.registry);
    expect(canReadResourceUri(v.vaultRegistry, v.ctx(), uri, aclFor)).toBeNull();
  });

  it("refuses an attachment write when the call carries no ACL", async () => {
    open({ handlerAclOnly: true });
    const args = { vault: "test", path: ".obsidian-work/x.png", content: "aGk=" };
    expect(outcome(await v.call("write_attachment", args, { acl: undefined }))).toBe("acl_denied");
  });
});

describe("which dot-folders count as a config folder", () => {
  it.each([
    "app.json",
    "community-plugins.json",
    "core-plugins.json",
    "appearance.json",
    "workspace.json",
    "bookmarks.json",
    "workspaces.json",
    "plugins/p/manifest.json",
    "plugins/p/data.json",
  ])("one holding %s does", (marker) => {
    open({ files: { [`.settings/${marker}`]: "{}" } });
    expect(verdicts(".settings/x.md")).toEqual(DENIED);
    expect(verdicts(".settings")).toEqual(DENIED);
  });

  it("covers every one of them, not the first", () => {
    open({ files: { ".obsidian/app.json": "{}", ".one/app.json": "{}", ".two/app.json": "{}" } });
    for (const p of [".obsidian/x", ".one/x", ".two/x"]) expect(verdicts(p)).toEqual(DENIED);
  });

  it("leaves other dot-folders, dot-files and nested folders alone", () => {
    open({
      files: { ".raw/a.md": "x", ".obsidian-tc/traces/s.jsonl": "x", "sub/.cfg/app.json": "{}" },
    });
    for (const p of [".raw/a.md", ".obsidian-tc/traces/s.jsonl", ".note.md", "sub/.cfg/x.md"])
      expect(verdicts(p)).toEqual(ALLOWED);
  });

  it("folds case and Unicode form, as for .obsidian", () => {
    open({ files: { ".Caf\u00e9/app.json": "{}" } });
    for (const p of [".Caf\u00e9/x", ".caf\u00e9/x", ".CAFE\u0301/x"])
      expect(verdicts(p)).toEqual(DENIED);
  });

  it("follows the disk while the server runs", async () => {
    open({ files: { ".later/note.md": "x" } });
    expect(verdicts(".later/note.md")).toEqual(ALLOWED);
    v.write(".later/app.json", "{}");
    await nextLook();
    expect(verdicts(".later/note.md")).toEqual(DENIED);
    v.write(".new/app.json", "{}");
    expect(verdicts(".new/note.md")).toEqual(DENIED);
  });

  // Otherwise any writer could close a dot-folder for good: the marker it wrote would be denied too.
  it("lets no tool turn a dot-folder into a config folder", async () => {
    open({ files: { ".raw/a.md": "x", "cfg/a.md": "x" } });
    symlinkSync(join(v.root, "cfg"), join(v.root, ".work"), "junction");
    for (const folder of [".raw", ".unborn", "cfg", ".RAW"])
      for (const marker of ["app.json", "plugins/p/data.json"]) {
        const args = { path: `${folder}/${marker}`, content: "{}" };
        expect(await call("write_note", args)).toBe("acl_denied");
      }
    expect(await call("write_note", { path: ".raw/b.md", content: "x" })).toBe("ALLOWED");
    expect(await call("write_note", { path: "other/app.json", content: "{}" })).toBe("ALLOWED");
    await nextLook();
    for (const p of [".raw/a.md", "cfg/a.md"]) expect(verdicts(p)).toEqual(ALLOWED);
  });

  it.each([
    ["plugins", ALLOWED],
    ["plugins/p", ALLOWED],
    ["plugins/data.json", ALLOWED],
    ["plugins/p/data.json", DENIED],
    ["plugins/p/manifest.json", DENIED],
    ["plugins/p/other.json", ALLOWED],
    ["plugins/p/deep/data.json", ALLOWED],
    ["plugins/p/data.json/x.md", ALLOWED],
    ["other/p/data.json", ALLOWED],
  ])("in an ordinary dot-folder, %s is judged by its exact shape", (rest, expected) => {
    open({ files: { ".raw/a.md": "x" } });
    expect(verdicts(`.raw/${rest}`)).toEqual(expected);
  });

  // write_note creates missing parents, so a folder is something a caller could put there.
  it.each(["app.json", "plugins/p/data.json"])("a folder named %s is no marker", async (name) => {
    open({ files: { ".raw/a.md": "x", "cfg/a.md": "x" } });
    symlinkSync(join(v.root, "cfg"), join(v.root, ".work"), "junction");
    for (const folder of [".raw", "cfg"])
      expect(await call("write_note", { path: `${folder}/${name}/n.md`, content: "x" })).toBe(
        "ALLOWED",
      );
    await nextLook();
    for (const p of [".raw/a.md", "cfg/a.md"]) expect(verdicts(p)).toEqual(ALLOWED);
  });

  it("denies every path while a root that exists has never been listed", () => {
    const folders = controlFoldersOf("not\0listable");
    expect([folders.covers("a.md"), folders.covers(".any/x.md")]).toEqual([true, true]);
    expect(folders.names()).not.toEqual(controlFoldersOf(join(tmpdir(), "no-such-vault")).names());
  });

  it("keeps the target of a link protected when the vault root goes away", async () => {
    open({ files: { "late/settings/a.md": "x" } });
    const root = join(v.root, "late");
    symlinkSync(join(root, "settings"), join(root, ".obsidian"), "junction");
    const folders = controlFoldersOf(root);
    expect(folders.covers("settings/a.md")).toBe(true);
    renameSync(root, join(v.root, "elsewhere"));
    await nextLook();
    expect([folders.covers("settings/a.md"), folders.covers("b.md")]).toEqual([true, false]);
  });

  it("denies every dot-folder when the vault root cannot be listed", () => {
    open();
    const gone = buildAcls(OPEN, [{ id: "g", path: join(v.root, "missing") }]).aclByVault.get("g");
    expect(evaluatePathAcl(gone, "read", ".any/x.md").allowed).toBe(false);
    expect(evaluatePathAcl(gone, "read", "a.md").allowed).toBe(true);
  });
});

describe("a config folder that is a link to an ordinary folder of the vault", () => {
  const link = (name: string, to: string) =>
    symlinkSync(join(v.root, to), join(v.root, name), "junction");

  const cannotHideListing = process.platform === "win32" || process.getuid?.() === 0;

  it("denies the folder under its real name", async () => {
    open({ files: { [`settings/${PLUGIN_DATA}`]: "{}", "settings-notes/a.md": "x" } });
    expect(verdicts("settings/x.md")).toEqual(ALLOWED);
    link(".obsidian", "settings");
    await nextLook();
    expect(verdicts("settings/x.md")).toEqual(DENIED);
    expect(verdicts("SETTINGS/x.md")).toEqual(DENIED);
    expect(verdicts("settings-notes/a.md")).toEqual(ALLOWED);
    expect(await call("read_note", { path: `settings/${PLUGIN_DATA}` })).toBe("acl_denied");
    expect(await call("read_note", { path: `.obsidian/${PLUGIN_DATA}` })).toBe("acl_denied");
  });

  it.skipIf(cannotHideListing)("does so when the vault root cannot be listed", async () => {
    open({ files: { "settings/app.json": "{}", "b.md": "x" } });
    link(".work", "settings");
    expect(verdicts("b.md")).toEqual(ALLOWED);
    await nextLook();
    chmodSync(v.root, 0o311);
    try {
      expect(verdicts("settings/a.md")).toEqual(DENIED);
      expect(verdicts(".any/a.md")).toEqual(DENIED);
      expect(verdicts("b.md")).toEqual(ALLOWED);
      expect(controlFoldersOf(v.root).covers("b.md")).toBe(true);
    } finally {
      chmodSync(v.root, 0o755);
    }
  });

  it("is left out of a rerun sandbox, whose copy has no link to recognize it by", async () => {
    open({
      files: {
        [`settings/${PLUGIN_DATA}`]: "{}",
        "Deep/Cfg/app.json": "{}",
        [WORK]: "{}",
        "a.md": "x",
        ".left-out-0/n.md": "a name the copy must not need for itself",
        ".left-out-1/n.md": "x",
        ".left-out-2/n.md": "x",
      },
    });
    link(".obsidian", "settings");
    link(".two", "Deep/Cfg");
    const staged = await stageSandbox("test", v.root, join(v.root, "no-cache"), 1000);
    try {
      expect(existsSync(join(staged.root, "a.md"))).toBe(true);
      for (const p of [`settings/${PLUGIN_DATA}`, WORK])
        expect(existsSync(join(staged.root, p))).toBe(false);
      // The staged database is a copy, so it can hold rows for these folders: still denied there.
      const vaults = [{ id: "test", path: staged.root }];
      const acl = buildAcls(OPEN, vaults).aclByVault.get("test");
      const readable = (p: string) => readableRel(acl, p, ["*"]);
      for (const p of ["settings/a.md", "Deep/Cfg/a.md", WORK]) expect(readable(p)).toBe(false);
      for (const p of ["a.md", "Deep/a.md", ".left-out-0/n.md"]) expect(readable(p)).toBe(true);
      expect(existsSync(join(staged.root, ".left-out-0/n.md"))).toBe(true);
    } finally {
      staged.dispose();
    }
  });

  it("is rebuilt in the copy under its name on disk, while the fingerprint keeps folded names", async () => {
    open({ files: { "Deep/Cfg/app.json": "{}", "Deep/a.md": "x", ".Work/app.json": "{}" } });
    link(".two", "Deep/Cfg");
    expect(controlFoldersOf(v.root).names()).toEqual([".two", ".work", "deep/cfg"]);
    const staged = await stageSandbox("test", v.root, join(v.root, "no-cache"), 1000);
    try {
      expect(readdirSync(join(staged.root, "Deep")).sort()).toEqual(["Cfg", "a.md"]);
      expect(readdirSync(staged.root)).toContain(".Work");
    } finally {
      staged.dispose();
    }
  });

  // Skipped where `deep` and `Deep` are one name (Windows and macOS by default; the probe answers
  // whether case folds): no such vault can exist there.
  it.skipIf(detectFsCaseSensitivity(tmpdir()) !== false)(
    "is rebuilt beside a file whose name differs from its parent only by case",
    async () => {
      open({ files: { "Deep/Cfg/app.json": "{}", deep: "an unrelated file", "a.md": "x" } });
      link(".obsidian", "Deep/Cfg");
      const staged = await stageSandbox("test", v.root, join(v.root, "no-cache"), 1000);
      try {
        expect(readFileSync(join(staged.root, "deep"), "utf8")).toBe("an unrelated file");
        const vaults = [{ id: "test", path: staged.root }];
        const acl = buildAcls(OPEN, vaults).aclByVault.get("test");
        if (acl === undefined) throw new Error("the copy has no ACL");
        const readable = (p: string) => readableRel(acl, p, ["*"]);
        expect(readable("Deep/Cfg/a.md")).toBe(false);
        // What the copied database's rows are filtered by.
        expect(makeIndexReadable(acl, new Map())("test")("Deep/Cfg/a.md")).toBe(false);
        for (const p of ["a.md", "deep", "Deep/a.md"]) expect(readable(p)).toBe(true);
      } finally {
        staged.dispose();
      }
    },
  );

  it("no copy is made when the folders to leave out are not known", () => {
    open();
    const names = controlFoldersOf("not\0listable").namesOnDisk();
    expect(() => denyInCopy(v.root, names)).toThrow(/could not be listed/);
  });

  it("does so for a renamed one, once it is a config folder", async () => {
    open({ files: { "deep/cfg/note.md": "x" } });
    link(".work", "deep/cfg");
    expect(verdicts("deep/cfg/note.md")).toEqual(ALLOWED);
    v.write("deep/cfg/app.json", "{}");
    await nextLook();
    expect(verdicts("deep/cfg/note.md")).toEqual(DENIED);
    expect(verdicts("deep/other.md")).toEqual(ALLOWED);
  });

  it("is not rewritten when a move updates the links to the moved file", async () => {
    const body = "[[a]] ![[pic.png]]";
    open({ files: { "settings/n.md": body, "b.md": body, "a.md": "x", "pic.png": "png" } });
    link(".obsidian", "settings");
    const moves = [
      ["move_note", { from: "a.md", to: "moved.md" }],
      ["move_attachment", { from: "pic.png", to: "moved.png" }],
    ] as const;
    for (const [tool, args] of moves) expect(await call(tool, { ...args })).toBe("ALLOWED");
    expect(readFileSync(join(v.root, "b.md"), "utf8")).toBe("[[moved]] ![[moved.png]]");
    expect(readFileSync(join(v.root, "settings/n.md"), "utf8")).toBe(body);
  });

  // The folder can still have rows in the index from before it was linked, so nothing may treat
  // the caller as one that reads the whole vault. A dot-folder never had any.
  it("makes the caller a restricted reader, which a renamed folder does not", async () => {
    open({ files: { "settings/a.md": "x", ".work/app.json": "{}" } });
    expect(readEnumerationUnrestricted(v.acl, ["*"])).toBe(true);
    link(".obsidian", "settings");
    await nextLook();
    expect(readEnumerationUnrestricted(v.acl, ["*"])).toBe(false);
  });

  it("does not deny the whole vault for a link to its root", () => {
    open();
    link(".obsidian", ".");
    expect(verdicts("a.md")).toEqual(ALLOWED);
  });
});

describe("cached answers", () => {
  // Persisted path sets are keyed by the fingerprint, on the promise that one fingerprint always
  // gives one answer per path. A config folder that appears has to move it.
  it("the fingerprint moves with the config folders and comes back when they go", async () => {
    open({ files: { ".later/a.md": "x", "cfg/a.md": "x" } });
    const before = v.acl.fingerprint(["read:notes"]);
    v.write(".later/app.json", "{}");
    await nextLook();
    const dot = v.acl.fingerprint(["read:notes"]);
    expect(dot).not.toBe(before);
    symlinkSync(join(v.root, "cfg"), join(v.root, ".obsidian"), "junction");
    await nextLook();
    expect(v.acl.fingerprint(["read:notes"])).not.toBe(dot);
    rmSync(join(v.root, ".obsidian"), { recursive: true });
    renameSync(join(v.root, ".later/app.json"), join(v.root, ".later/other.json"));
    await nextLook();
    expect(v.acl.fingerprint(["read:notes"])).toBe(before);
  });
});

describe("git tools, which hand a path to git as it is", () => {
  // Git takes a folder as everything below it, so a readable parent would include the protected one.
  it.each([
    ["git_diff", "POST /obsidian-tc/v1/git/diff", { diff: "+x" }, (path: string) => ({ path })],
    [
      "git_stage",
      "POST /obsidian-tc/v1/git/stage",
      { staged: 1 },
      (path: string) => ({ paths: ["a.md", path] }),
    ],
  ])("%s refuses a folder that holds a protected one", async (tool, route, result, input) => {
    const m = makeM4Vault({
      files: { "docs/cfg/a.md": "x", "docs/b.md": "x", "other/c.md": "x", "a.md": "x" },
      installed: ["git"],
      routes: { [route]: { body: { ok: true, result } } },
    });
    try {
      symlinkSync(join(m.root, "docs/cfg"), join(m.root, ".obsidian"), "junction");
      const acl = buildAcls(OPEN, [{ id: "test", path: m.root }]).aclByVault.get("test");
      const run = async (path: string) =>
        outcome(await m.call(tool, { vault: "test", ...input(path) }, { acl }));
      expect(await run("docs")).toBe("acl_denied");
      expect(await run("DOCS/")).toBe("acl_denied");
      expect(await run("docs/cfg")).toBe("acl_denied");
      expect(await run("docs/b.md")).toBe("ALLOWED");
      expect(await run("other")).toBe("ALLOWED");
    } finally {
      m.cleanup();
    }
  });
});

describe("a retry with an idempotency key", () => {
  it("still matches its first call after a config folder appears", async () => {
    open({ files: { ".later/a.md": "x" } });
    const before = idempotencyAuthorization(v.ctx());
    v.write(".later/app.json", "{}");
    await nextLook();
    expect(verdicts(".later/a.md")).toEqual(DENIED);
    expect(idempotencyAuthorization(v.ctx())).toBe(before);
  });
});

describe("a protected name that cannot be resolved", () => {
  it("is denied by its name, not reported as a bad path", () => {
    open();
    symlinkSync(tmpdir(), join(v.root, ".obsidian"), "junction");
    expect(defaultDeniedUnderEitherName(v.root, ".obsidian/x.png")).toBe(true);
  });
});

describe("a vault registered at runtime", () => {
  it("gets the same protection as a configured one", () => {
    open();
    const late = join(v.root, "late");
    mkdirSync(join(late, ".cfg"), { recursive: true });
    writeFileSync(join(late, ".cfg", "app.json"), "{}");
    const first = { id: "first", path: join(v.root, "first") };
    mkdirSync(first.path);
    const vaults = new VaultRegistry([first]);
    const { acl, aclByVault } = buildLiveAcls(OPEN, [first], vaults);
    vaults.register({ id: "late", path: late });
    expect(aclByVault.has("late")).toBe(true);
    const index = makeIndexReadable(acl, aclByVault)("late");
    expect([index(".cfg/x.md"), index("a.md")]).toEqual([false, true]);
  });
});
