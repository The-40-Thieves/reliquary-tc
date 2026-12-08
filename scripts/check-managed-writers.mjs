#!/usr/bin/env node
// Managed-review writer inventory gate.
//
// A marked managed-review runtime must be the only writer to its vault, and it holds a
// write-ownership guard (packages/server/src/vault/managed-write-ownership.ts). Many files under
// packages/server/src mutate the filesystem; few of them call the guard. This gate ties the two
// lists together: it finds every filesystem-mutating call site in the server source and requires
// each one to be classified in scripts/managed-writers-inventory.json.
//
// THIS IS AN INVENTORY AID, NOT PROOF THAT THE FEATURE IS SAFE. It shows that every write site
// was put in a class with a note, and that no write site appeared or vanished since. It
// does not prove a class is right, that a guard call runs before the write it is named for, or
// that the deployment has no other writer (SQLite, child processes, provider packages, the host).
// Those stay with the acceptance work in docs/plans/remote-human-approval-production-security.md.
//
// It fails when:
//   * a call site is not in the inventory (a new write nobody classified);
//   * the inventory names a site, or more sites, than the source has (a stale entry);
//   * an entry has an unknown class, no note, or is listed twice;
//   * a `vault-guarded` entry names no guard, or a guard the scan cannot find;
//   * more sites are `unreviewed` than the inventory's `unreviewedCeiling` allows;
//   * a source file does not parse, or the scan is below its floors (no files, no sites).
//
// Entries are keyed by file, enclosing function and API name, with a count. Line numbers are only
// printed, never compared, so an unrelated edit above a write does not break the gate.
//
// Usage: node scripts/check-managed-writers.mjs [--list]
//   --list   print every scanned site with its line and class, for reviewing the inventory.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzeSources, siteKey } from "./lib/managed-writers-scan.mjs";
import { trustedExecutable } from "./lib/trusted-exec.mjs";

const INVENTORY = "scripts/managed-writers-inventory.json";
const SOURCE_DIR = "packages/server/src";
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];
/** The repository scan must see at least this much, or it is scanning the wrong thing. */
const REPO_FLOORS = { files: 400, sites: 100 };
// The least any scan may see: an empty scan is a broken scan, not a clean one.
const MIN_FLOORS = { files: 1, sites: 1 };
const GUARD = "requireManagedWriteOwnership";

export const CLASSES = {
  "vault-guarded":
    "May write inside a vault root. `guard` names the requireManagedWriteOwnership call or calls it sits behind.",
  "private-state":
    "Writes under the cache directory only (databases, auth keys and secrets, spools, caches, extracted runtimes).",
  temp: "Writes under the operating system's temporary directory only.",
  "cli-only":
    "Reached only from a CLI command that a marked runtime refuses to run. It may write to a vault or to a path the operator names.",
  "marked-refused":
    "Runs in the server process, but marked startup refuses the setting that turns it on. The note names the refusal.",
  "host-config":
    "Writes the server's own configuration file, outside the vault and the cache directory.",
  "binding-only":
    "Hands a write primitive on without calling it. The sites that call it are inventoried on their own.",
  "read-only":
    "Opens a file for reading only. Counted because a flag sits in a local constant, which the scan does not resolve. The note says where the flags come from.",
  unreviewed: "Nobody has classified this site yet. Held to `unreviewedCeiling`.",
};

const entryKey = (e) => `${e.file}#${e.function}#${e.call}`;

function groupSites(sites) {
  const groups = new Map();
  for (const site of sites) {
    const key = siteKey(site);
    const group = groups.get(key) ?? { ...site, lines: [] };
    group.lines.push(site.line);
    groups.set(key, group);
  }
  return groups;
}

function entryProblems(entry, key, guardKeys) {
  const out = [];
  if (!Object.hasOwn(CLASSES, entry.class))
    out.push(
      `${key}: unknown class "${entry.class}". Use one of: ${Object.keys(CLASSES).join(", ")}.`,
    );
  if (typeof entry.note !== "string" || entry.note.trim() === "")
    out.push(`${key}: needs a note saying why it is in class "${entry.class}".`);
  if (entry.class !== "vault-guarded") return out;
  const guards = Array.isArray(entry.guard) ? entry.guard : [];
  if (guards.length === 0)
    out.push(`${key}: class vault-guarded names no guard. Add "guard": ["FILE#FUNCTION"].`);
  for (const guard of guards)
    if (!guardKeys.has(guard)) out.push(`${key}: guard "${guard}" is not a scanned ${GUARD} call.`);
  return out;
}

function countProblem(key, group, recorded) {
  const lines = `line(s) ${group.lines.join(", ")}`;
  if (group.lines.length > recorded)
    return (
      `unclassified write: ${key}: scan finds ${group.lines.length} site(s) (${lines}), ` +
      `inventory records ${recorded}. Review the new one, then raise "count".`
    );
  return (
    `stale inventory entry: ${key}: inventory records ${recorded} site(s), scan finds ` +
    `${group.lines.length} (${lines}). Lower "count".`
  );
}

function matchProblems(groups, entries) {
  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    const key = entryKey(entry);
    if (seen.has(key)) out.push(`duplicate inventory entry: ${key}.`);
    seen.add(key);
    const group = groups.get(key);
    const recorded = entry.count ?? 1;
    if (!group) out.push(`stale inventory entry: ${key} matches no call site. Remove it.`);
    else if (group.lines.length !== recorded) out.push(countProblem(key, group, recorded));
  }
  for (const [key, group] of groups) {
    if (seen.has(key)) continue;
    for (const line of group.lines)
      out.push(
        `unclassified write: ${group.file}:${line} in ${group.function} calls ${group.call}. ` +
          `Route it through the guarded vault writer, or add it to ${INVENTORY} with a class.`,
      );
  }
  return out;
}

function summarise(scan, groups, entries) {
  const byClass = {};
  const unreviewed = [];
  for (const entry of entries) {
    const found = groups.get(entryKey(entry))?.lines.length ?? 0;
    byClass[entry.class] = (byClass[entry.class] ?? 0) + found;
    if (entry.class === "unreviewed" && found > 0) unreviewed.push(entryKey(entry));
  }
  const guardCalls = scan.guards.filter((g) => g.call === GUARD);
  return {
    files: scan.files,
    sites: scan.sites.length,
    keys: groups.size,
    filesWithSites: new Set(scan.sites.map((s) => s.file)).size,
    guardCalls: guardCalls.length,
    filesWithGuard: new Set(guardCalls.map((g) => g.file)).size,
    byClass,
    unreviewed,
  };
}

/**
 * Compare a scan with an inventory. `floors` is the least a scan may see; the defaults refuse an
 * empty scan, and the repository run raises them (REPO_FLOORS).
 */
export function compareInventory(scan, inventory, floors = MIN_FLOORS) {
  const entries = Array.isArray(inventory.sites) ? inventory.sites : [];
  const groups = groupSites(scan.sites);
  const guardKeys = new Set(
    scan.guards.filter((g) => g.call === GUARD).map((g) => `${g.file}#${g.function}`),
  );
  const problems = [...scan.errors];
  if (scan.files < floors.files)
    problems.push(`scanned ${scan.files} file(s), floor ${floors.files}: the scan saw too little.`);
  if (scan.sites.length < floors.sites)
    problems.push(`found ${scan.sites.length} call site(s), floor ${floors.sites}.`);
  for (const entry of entries) problems.push(...entryProblems(entry, entryKey(entry), guardKeys));
  problems.push(...matchProblems(groups, entries));
  const summary = summarise(scan, groups, entries);
  const ceiling = inventory.unreviewedCeiling ?? 0;
  const unreviewedSites = summary.byClass.unreviewed ?? 0;
  if (unreviewedSites > ceiling)
    problems.push(
      `${unreviewedSites} unreviewed site(s), ceiling ${ceiling}. Classify them; do not raise the ceiling.`,
    );
  return { problems, summary, groups };
}

function listSources(root) {
  const listed = execFileSync(trustedExecutable("git"), ["ls-files", "--", SOURCE_DIR], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return listed
    .split("\n")
    .map((f) => f.trim().replaceAll("\\", "/"))
    .filter((f) => SOURCE_EXTENSIONS.some((ext) => f.endsWith(ext)));
}

/** Scan the checkout at `root` against its committed inventory. */
export function runGate(root) {
  const sources = listSources(root).map((file) => ({
    file,
    source: readFileSync(join(root, file), "utf8"),
  }));
  const inventory = JSON.parse(readFileSync(join(root, INVENTORY), "utf8"));
  return { ...compareInventory(analyzeSources(sources), inventory, REPO_FLOORS), inventory };
}

function printList(result) {
  const classOf = new Map(result.inventory.sites.map((e) => [entryKey(e), e.class]));
  for (const [key, group] of [...result.groups].sort(([a], [b]) => a.localeCompare(b)))
    for (const line of group.lines)
      console.log(
        `${group.file}:${line}\t${group.function}\t${group.call}\t${classOf.get(key) ?? "UNCLASSIFIED"}`,
      );
}

function printSummary(summary) {
  console.log(
    `managed writers: ${summary.sites} call site(s) under ${summary.keys} key(s) in ` +
      `${summary.filesWithSites} of ${summary.files} file(s); ${summary.guardCalls} ${GUARD} ` +
      `call(s) in ${summary.filesWithGuard} file(s).`,
  );
  const counts = new Map(Object.entries(summary.byClass));
  for (const name of Object.keys(CLASSES))
    console.log(`  ${name.padEnd(15)} ${String(counts.get(name) ?? 0).padStart(4)}`);
  for (const key of summary.unreviewed) console.log(`  unreviewed: ${key}`);
  console.log("This is an inventory aid, not proof that managed review is safe to enable.");
}

function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const result = runGate(root);
  if (process.argv.includes("--list")) printList(result);
  if (result.problems.length > 0) {
    console.error(`check-managed-writers: ${result.problems.length} problem(s)\n`);
    for (const problem of result.problems) console.error(`  - ${problem}`);
    console.error(`\nClasses (see ${INVENTORY}):`);
    for (const [name, text] of Object.entries(CLASSES)) console.error(`  ${name}: ${text}`);
    process.exit(1);
  }
  printSummary(result.summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
