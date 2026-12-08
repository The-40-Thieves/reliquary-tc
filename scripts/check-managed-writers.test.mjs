// Tests for scripts/check-managed-writers.mjs: the inventory gate over every filesystem-mutating
// call site under packages/server/src. Fixtures are source text, never files on disk.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLASSES, compareInventory, runGate } from "./check-managed-writers.mjs";
import { analyzeSources, siteKey } from "./lib/managed-writers-scan.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FILE = "packages/server/src/fixture.ts";

const scan = (source, file = FILE) => analyzeSources([{ file, source }]);
const calls = (source) => scan(source).sites.map((s) => `${s.function}:${s.call}`);
function entry(fn, call, more = {}) {
  const base = {
    file: FILE,
    function: fn,
    call,
    count: 1,
    class: "private-state",
    note: "fixture",
  };
  return { ...base, ...more };
}
const problemsOf = (source, sites, more = {}) =>
  compareInventory(scan(source), { unreviewedCeiling: 0, sites, ...more }).problems;

const ONE_WRITE = `
  import { writeFileSync } from "node:fs";
  export function save(p) { writeFileSync(p, "x"); }`;

test("a classified write passes", () => {
  assert.deepEqual(problemsOf(ONE_WRITE, [entry("save", "fs.writeFileSync")]), []);
});

test("an unclassified new write fails and the message names the site", () => {
  const source = `${ONE_WRITE}
  import { rmSync } from "node:fs";
  export function wipe(p) { rmSync(p); }`;
  const problems = problemsOf(source, [entry("save", "fs.writeFileSync")]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /unclassified write/);
  assert.match(problems[0], /packages\/server\/src\/fixture\.ts:5/);
  assert.match(problems[0], /wipe/);
  assert.match(problems[0], /fs\.rmSync/);
});

test("a second write in an inventoried function fails until the count is raised", () => {
  const source = `
    import { writeFileSync } from "node:fs";
    export function save(p) { writeFileSync(p, "x"); writeFileSync(p + ".bak", "x"); }`;
  const problems = problemsOf(source, [entry("save", "fs.writeFileSync")]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /scan finds 2/);
  assert.deepEqual(problemsOf(source, [entry("save", "fs.writeFileSync", { count: 2 })]), []);
});

test("a stale inventory entry fails", () => {
  const stale = entry("gone", "fs.unlinkSync");
  const problems = problemsOf(ONE_WRITE, [entry("save", "fs.writeFileSync"), stale]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /stale inventory entry/);
  assert.match(problems[0], /fixture\.ts#gone#fs\.unlinkSync/);
});

test("an inventory count above what the scan finds is stale", () => {
  const problems = problemsOf(ONE_WRITE, [entry("save", "fs.writeFileSync", { count: 3 })]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /inventory records 3/);
});

test("a write inside a comment or a string is ignored", () => {
  const source = `
    import { readFileSync } from "node:fs";
    // writeFileSync(path, data) used to live here
    /* fs.rmSync(dir, { recursive: true }) */
    const doc = "call fs.unlinkSync(path) to remove it";
    const tpl = \`renameSync(a, b) and Bun.write(p, d)\`;
    export const read = (p) => readFileSync(p, "utf8");`;
  assert.deepEqual(scan(source).sites, []);
});

test("zero files fails, and zero call sites fails", () => {
  const none = compareInventory(analyzeSources([]), { unreviewedCeiling: 0, sites: [] });
  assert.ok(none.problems.some((p) => /scanned 0 file/.test(p)));
  const noSites = problemsOf("export const x = 1;", []);
  assert.ok(noSites.some((p) => /found 0 call site/.test(p)));
});

test("every import form of node:fs is followed", () => {
  const source = `
    import { writeFileSync as put, promises as fsp } from "node:fs";
    import * as fs from "node:fs";
    import nodeFs from "fs";
    import { rm } from "node:fs/promises";
    import * as fsPromises from "fs/promises";
    export async function all(p) {
      put(p, "");
      fs.appendFileSync(p, "");
      nodeFs.mkdirSync(p);
      await fsp.rename(p, p);
      await fs.promises.unlink(p);
      await rm(p);
      await fsPromises.copyFile(p, p);
      nodeFs["truncateSync"](p);
    }`;
  assert.deepEqual(calls(source), [
    "all:fs.writeFileSync",
    "all:fs.appendFileSync",
    "all:fs.mkdirSync",
    "all:fs/promises.rename",
    "all:fs/promises.unlink",
    "all:fs/promises.rm",
    "all:fs/promises.copyFile",
    "all:fs.truncateSync",
  ]);
});

test("require, dynamic import, aliases and destructures are followed", () => {
  const source = `
    const fs = require("node:fs");
    const { symlinkSync: ln } = require("fs");
    export async function all(p) {
      const { chmod } = await import("node:fs/promises");
      const mod = await import("node:fs");
      const promises = fs.promises;
      const { writeFile } = promises;
      fs.linkSync(p, p);
      ln(p, p);
      await chmod(p, 0o600);
      mod.rmdirSync(p);
      await writeFile(p, "");
    }`;
  assert.deepEqual(calls(source), [
    "all:fs.linkSync",
    "all:fs.symlinkSync",
    "all:fs/promises.chmod",
    "all:fs.rmdirSync",
    "all:fs/promises.writeFile",
  ]);
});

test("a mutating function passed as a value counts, as does a namespace handed on", () => {
  const source = `
    import fs, { unlinkSync } from "node:fs";
    export const deps = { remove: unlinkSync };
    export function hand(other) { other(fs); }`;
  assert.deepEqual(calls(source), ["deps:fs.unlinkSync", "hand:fs.*"]);
});

test("open counts only with a write flag", () => {
  const source = `
    import { constants, openSync } from "node:fs";
    import { open } from "node:fs/promises";
    export async function f(p, flags) {
      openSync(p);
      openSync(p, "r");
      openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
      await open(p, "r");
      openSync(p, "wx");
      openSync(p, "a+");
      openSync(p, constants.O_WRONLY | constants.O_CREAT);
      openSync(p, flags);
      await open(p, "r+");
    }`;
  assert.deepEqual(calls(source), [
    "f:fs.openSync",
    "f:fs.openSync",
    "f:fs.openSync",
    "f:fs.openSync",
    "f:fs/promises.open",
  ]);
});

test("open counts when any part of its flags is not a known read-only constant", () => {
  const source = `
    import { constants, openSync } from "node:fs";
    const optional = constants;
    export function f(p, flags, pick) {
      openSync(p, constants.O_RDONLY | (optional.O_NOFOLLOW ?? 0));
      openSync(p, pick ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NONBLOCK);
      openSync(p, flags | constants.O_NOFOLLOW);
      openSync(p, constants.O_RDONLY | extra());
      openSync(p, constants.O_RDONLY + flags);
      openSync(p, constants[flags]);
    }`;
  assert.deepEqual(calls(source), [
    "f:fs.openSync",
    "f:fs.openSync",
    "f:fs.openSync",
    "f:fs.openSync",
  ]);
});

test("open counts when a flag has an O_ name the scan does not know", () => {
  const source = `
    import { constants, openSync } from "node:fs";
    const O_WRITE = constants.O_WRONLY | constants.O_CREAT;
    export function f(p) {
      openSync(p, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      openSync(p, O_WRITE);
      openSync(p, constants.O_RDONLY | O_WRITE);
      openSync(p, constants.O_TMPFILE);
    }`;
  assert.deepEqual(calls(source), ["f:fs.openSync", "f:fs.openSync", "f:fs.openSync"]);
});

test("open counts when a flag is a bare name, even one that reads like a read-only constant", () => {
  const source = `
    import { constants, openSync } from "node:fs";
    const O_RDONLY = constants.O_WRONLY | constants.O_CREAT;
    const { O_NOFOLLOW } = constants;
    export function f(p) {
      openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
      openSync(p, O_RDONLY);
      openSync(p, constants.O_RDONLY | O_NOFOLLOW);
    }`;
  assert.deepEqual(calls(source), ["f:fs.openSync", "f:fs.openSync"]);
});

test("open counts when a read-only flag name is read from an object that is not fs constants", () => {
  const source = `
    import fs, { constants, openSync } from "node:fs";
    const mine = { O_RDONLY: constants.O_WRONLY | constants.O_CREAT };
    const same = constants;
    export function f(p, given) {
      openSync(p, fs.constants.O_RDONLY | same.O_NOFOLLOW);
      openSync(p, mine.O_RDONLY);
      openSync(p, given.O_RDONLY);
      openSync(p, constants.O_RDONLY | mine.O_NOFOLLOW);
      openSync(p, fs.O_RDONLY);
    }`;
  assert.deepEqual(calls(source), [
    "f:fs.openSync",
    "f:fs.openSync",
    "f:fs.openSync",
    "f:fs.openSync",
  ]);
});

test("an import placed after the alias that uses it is still followed", () => {
  const body = `
    const w = writeFileSync;
    export function f(p) { w(p, "x"); }`;
  const line = `import { writeFileSync } from "node:fs";`;
  const early = calls(`${line}${body}`);
  assert.ok(early.includes("f:fs.writeFileSync"));
  assert.deepEqual(calls(`${body}\n${line}`), early);
});

test("a local name that shadows an import, and a same-named method elsewhere, do not count", () => {
  const source = `
    import { rename, link } from "node:fs/promises";
    export function a(rename) { return rename("x"); }
    export function b(items) { for (const link of items) link(); }
    export function c(store) { store.rename("a", "b"); store.writeFileSync("p"); }
    export function d() { const rm = () => 1; return rm(); }
    type Remover = typeof rename;
    export const e = { rename: 1, link: 2 };`;
  assert.deepEqual(scan(source).sites, []);
});

test("Bun write APIs count", () => {
  const source = `
    import { file, write } from "bun";
    export async function f(p) {
      await Bun.write(p, "x");
      await write(p, "x");
      Bun.file(p).writer();
      await file(p).delete();
      await Bun.file(p).text();
    }`;
  assert.deepEqual(calls(source), [
    "f:Bun.write",
    "f:Bun.write",
    "f:Bun.file.writer",
    "f:Bun.file.delete",
  ]);
});

const NATIVE_CASES = {
  "a native write primitive counts where it is used, not where it is feature-tested": {
    source: `
    export function del(nativeIo, abs) {
      if (nativeIo?.safeUnlink) {
        nativeIo.safeUnlink(abs);
        return;
      }
      const ok = typeof nativeIo.safeRmdir === "function" && nativeIo.safeRmdir !== undefined;
      const write = ok ? nativeIo?.safeWriteNoteExclusive : nativeIo?.safeWriteNoteAtomic;
      write(abs);
    }`,
    counted: ["safeUnlink", "safeWriteNoteExclusive", "safeWriteNoteAtomic"],
  },
  "a native write primitive picked by a logical operator counts, a tested one does not": {
    source: `
    export function del(io, other, abs) {
      const write = io.safeWriteNoteAtomic || other;
      write(abs);
      (io.safeUnlink ?? other)(abs);
      const move = other && io.safeRenameNoReplace;
      move(abs);
      if (other && io.safeRmdir) return;
      io.safeRmdir && other(abs);
    }`,
    counted: ["safeWriteNoteAtomic", "safeUnlink", "safeRenameNoReplace"],
  },
};

for (const [name, { source, counted }] of Object.entries(NATIVE_CASES))
  test(name, () => {
    const expected = counted.map((primitive) => `del:native.${primitive}`);
    assert.deepEqual(calls(source), expected);
  });

test("the enclosing name covers methods, object members and nested callbacks", () => {
  const source = `
    import { rmSync, mkdirSync } from "node:fs";
    mkdirSync("top");
    export class Store {
      sweep(dirs) { dirs.forEach((d) => rmSync(d)); }
    }
    export const tool = { handler: async (p) => { rmSync(p); } };
    export function outer() { const inner = () => rmSync("x"); return inner; }`;
  assert.deepEqual(calls(source), [
    "<module>:fs.mkdirSync",
    "Store.sweep:fs.rmSync",
    "tool.handler:fs.rmSync",
    "outer.inner:fs.rmSync",
  ]);
});

test("keys do not move when unrelated lines shift", () => {
  const shifted = `\n\n// a new comment\nconst unrelated = 1;\n${ONE_WRITE}`;
  assert.deepEqual(scan(shifted).sites.map(siteKey), scan(ONE_WRITE).sites.map(siteKey));
  assert.notEqual(scan(shifted).sites[0].line, scan(ONE_WRITE).sites[0].line);
});

test("Windows separators are normalised to forward slashes", () => {
  const win = scan(ONE_WRITE, "packages\\server\\src\\fixture.ts");
  assert.equal(win.sites[0].file, FILE);
  assert.deepEqual(
    compareInventory(win, { unreviewedCeiling: 0, sites: [entry("save", "fs.writeFileSync")] })
      .problems,
    [],
  );
});

test("a file that does not parse is a problem, not an empty scan", () => {
  const broken = analyzeSources([{ file: FILE, source: "export function ( {" }]);
  assert.equal(broken.errors.length, 1);
  const { problems } = compareInventory(broken, { unreviewedCeiling: 0, sites: [] });
  assert.ok(problems.some((p) => /does not parse/.test(p)));
});

const GUARDED = `
  import { renameSync } from "node:fs";
  import { requireManagedWriteOwnership } from "./managed-write-ownership";
  export function commit(a, b) { requireManagedWriteOwnership(); renameSync(a, b); }
  export function loose(a, b) { renameSync(a, b); }`;

test("a vault-guarded entry must name a guard call that the scan finds", () => {
  const ok = entry("commit", "fs.renameSync", {
    class: "vault-guarded",
    guard: [`${FILE}#commit`],
  });
  const loose = (guard) =>
    entry("loose", "fs.renameSync", { class: "vault-guarded", ...(guard ? { guard } : {}) });
  assert.deepEqual(problemsOf(GUARDED, [ok, loose([`${FILE}#commit`])]), []);
  assert.match(problemsOf(GUARDED, [ok, loose()])[0], /names no guard/);
  assert.match(problemsOf(GUARDED, [ok, loose([`${FILE}#loose`])])[0], /is not a scanned/);
});

test("an unknown class, a missing note and a duplicate entry are refused", () => {
  const good = entry("save", "fs.writeFileSync");
  assert.match(problemsOf(ONE_WRITE, [{ ...good, class: "fine" }])[0], /unknown class "fine"/);
  assert.match(problemsOf(ONE_WRITE, [{ ...good, note: " " }])[0], /needs a note/);
  assert.ok(problemsOf(ONE_WRITE, [good, good]).some((p) => /duplicate inventory entry/.test(p)));
});

test("unreviewed entries are listed and held to the ceiling", () => {
  const unreviewed = [entry("save", "fs.writeFileSync", { class: "unreviewed" })];
  const over = compareInventory(scan(ONE_WRITE), { unreviewedCeiling: 0, sites: unreviewed });
  assert.ok(over.problems.some((p) => /1 unreviewed site\(s\), ceiling 0/.test(p)));
  const at = compareInventory(scan(ONE_WRITE), { unreviewedCeiling: 1, sites: unreviewed });
  assert.deepEqual(at.problems, []);
  assert.deepEqual(at.summary.unreviewed, [`${FILE}#save#fs.writeFileSync`]);
});

test("every class carries a description", () => {
  assert.ok(Object.keys(CLASSES).includes("unreviewed"));
  for (const text of Object.values(CLASSES)) assert.ok(text.length > 20);
});

test("the committed inventory matches the source, above the floors", () => {
  const result = runGate(ROOT);
  assert.deepEqual(result.problems, []);
  assert.ok(result.summary.files >= 400, "scans the server source tree");
  assert.ok(result.summary.sites >= 100, "finds the known write sites");
  assert.ok(result.summary.byClass["vault-guarded"] >= 10, "the guarded boundary is inventoried");
});

test("the CLI exits 0 on the repository and prints the per-class summary", () => {
  const run = spawnSync(process.execPath, ["scripts/check-managed-writers.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /vault-guarded/);
  assert.match(run.stdout, /inventory aid/);
});
