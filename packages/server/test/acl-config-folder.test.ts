// Obsidian lets a user move the config folder to any other top-level dot-folder, and to more than
// one. Each holds what `.obsidian` holds (plugin data.json files with API keys), so the hard
// default-deny covers them too, for every operation and for every reader of the ACL.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import { makeIndexReadable } from "../src/acl";
import { canReadResourceUri } from "../src/mcp/resources";
import { buildAcls, buildLiveAcls } from "../src/runtime/acl-build";
import { registerM3Tools } from "../src/tools/m3";
import { evaluatePathAcl } from "../src/vault/acl-path";
import { readableRel } from "../src/vault/acl-read-filter";
import { SNAPSHOT_MAX_AGE_MS } from "../src/vault/control-folders";
import { VaultRegistry } from "../src/vault/registry";
import { stageSandbox } from "../src/workspace/rerun";
import { makeTestVault, type TestVault, type TestVaultOptions } from "./m1-helpers";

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

  it.skipIf(cannotHideListing)("does so when the vault root cannot be listed", () => {
    open({ files: { "settings/a.md": "x" } });
    link(".obsidian", "settings");
    chmodSync(v.root, 0o311);
    try {
      expect(verdicts("settings/a.md")).toEqual(DENIED);
      expect(verdicts(".any/a.md")).toEqual(DENIED);
    } finally {
      chmodSync(v.root, 0o755);
    }
  });

  it("is left out of a rerun sandbox, whose copy has no link to recognize it by", async () => {
    open({ files: { [`settings/${PLUGIN_DATA}`]: "{}", "a.md": "x" } });
    link(".obsidian", "settings");
    const staged = await stageSandbox("test", v.root, join(v.root, "no-cache"), 1000);
    try {
      expect(existsSync(join(staged.root, "a.md"))).toBe(true);
      expect(existsSync(join(staged.root, "settings"))).toBe(false);
    } finally {
      staged.dispose();
    }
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
