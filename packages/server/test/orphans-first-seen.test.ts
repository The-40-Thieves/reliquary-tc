// find_orphans include_first_seen (Refs #1333): the per-caller first-seen ledger. Which orphans
// are new to a caller, who owns a ledger, what a caller may never learn from one, and how its
// rows are bounded.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LEDGER_TTL_MS, MAX_LEDGERS_PER_CALLER } from "../src/tools/m1/orphans-first-seen";
import { makeTestVault, type TestVault, type TestVaultOptions } from "./m1-helpers";

type Row = Record<string, unknown>;
type Over = Parameters<TestVault["call"]>[2];

const T0 = Date.UTC(2026, 11, 1);
const DAY = 86_400_000;
const at = (ms: number): string => new Date(ms).toISOString();

const FILES = {
  "pub/a.md": "a",
  "pub/b.md": "b",
  "pub/c.md": "c",
  "secret/x.md": "x",
  "secret/y.md": "y",
};
const SECRET_RULE = { acl: { rules: [{ glob: "secret/**", scopes: ["read:secret"] }] } };
const NO_SECRET = { grantedScopes: new Set(["read:notes"]) };
const WITH_SECRET = { grantedScopes: new Set(["read:notes", "read:secret"]) };

let open: TestVault | undefined;
afterEach(() => {
  open?.cleanup();
  open = undefined;
});

function make(opts: TestVaultOptions = {}): TestVault {
  open = makeTestVault({ files: FILES, ...opts });
  return open;
}

/** One tracked call at a fixed server time. */
async function scan(v: TestVault, now: number, input: Row = {}, over: Over = {}): Promise<Row> {
  const r = await v.call(
    "find_orphans",
    { vault: v.id, include_first_seen: true, ...input },
    { now: () => now, ...over },
  );
  expect(r.ok).toBe(true);
  return (r as { data: Row }).data;
}

const seen = (d: Row): Row[] => d.first_seen as Row[];
const newPaths = (d: Row): string[] =>
  seen(d)
    .filter((s) => s.new === true)
    .map((s) => s.path as string)
    .sort();

interface Stored {
  caller: string;
  path: string;
  first_seen_at: number;
}
const stored = (v: TestVault): Stored[] =>
  v.db
    .prepare("SELECT caller, path, first_seen_at FROM orphan_first_seen ORDER BY caller, path")
    .all() as Stored[];
const ledgers = (v: TestVault, caller: string): number =>
  (
    v.db
      .prepare("SELECT COUNT(DISTINCT query_key) AS n FROM orphan_first_seen WHERE caller = ?")
      .get(caller) as { n: number }
  ).n;

describe("find_orphans include_first_seen", () => {
  it("is off by default: no first-seen field in the answer and no row stored", async () => {
    const v = make();
    const r = await v.call("find_orphans", { vault: v.id });
    const d = (r as { data: Row }).data;
    for (const key of ["first_seen", "new_total", "new_since", "run_at", "first_seen_warning"])
      expect(d).not.toHaveProperty(key);
    expect(d.next_cursor).toBeNull();
    expect(stored(v)).toEqual([]);
  });

  it("a caller's first scan sees every orphan as new and has no earlier scan to compare to", async () => {
    const v = make();
    const d = await scan(v, T0);
    expect(d.total).toBe(5);
    expect(d.new_total).toBe(5);
    expect(d.new_since).toBeNull();
    expect(d.run_at).toBe(at(T0));
    expect(seen(d)).toHaveLength(5);
    expect(seen(d)[0]).toEqual({ path: "pub/a.md", first_seen_at: at(T0), new: true });
  });

  it("a second scan marks only the orphans that appeared since the first", async () => {
    const v = make();
    await scan(v, T0);
    v.write("pub/d.md", "d");
    const d = await scan(v, T0 + DAY);
    expect(d.total).toBe(6);
    expect(d.new_total).toBe(1);
    expect(newPaths(d)).toEqual(["pub/d.md"]);
    expect(d.new_since).toBe(at(T0));
    const byPath = new Map(seen(d).map((s) => [s.path, s.first_seen_at]));
    expect(byPath.get("pub/a.md")).toBe(at(T0));
    expect(byPath.get("pub/d.md")).toBe(at(T0 + DAY));
  });

  it("a scan that finds nothing new says so", async () => {
    const v = make();
    await scan(v, T0);
    const d = await scan(v, T0 + DAY);
    expect(d.new_total).toBe(0);
    expect(newPaths(d)).toEqual([]);
  });

  it("new_since repeats an earlier comparison, so a retried call loses nothing", async () => {
    const v = make();
    const first = await scan(v, T0);
    v.write("pub/d.md", "d");
    const second = await scan(v, T0 + DAY);
    expect(newPaths(second)).toEqual(["pub/d.md"]);
    // The answer above never arrived: asked again, plain, the note is no longer new.
    expect((await scan(v, T0 + DAY + 1)).new_total).toBe(0);
    const pinned = await scan(v, T0 + DAY + 2, { new_since: first.run_at });
    expect(newPaths(pinned)).toEqual(["pub/d.md"]);
    expect(pinned.new_since).toBe(first.run_at);
  });

  it("new_since alone turns tracking on", async () => {
    const v = make();
    const r = await v.call("find_orphans", { vault: v.id, new_since: at(T0) });
    expect((r as { data: Row }).data.new_total).toBe(5);
  });

  it("a later page keeps the comparison of the first page", async () => {
    const v = make();
    await scan(v, T0);
    v.write("pub/d.md", "d");
    v.write("secret/z.md", "z");
    const one = await scan(v, T0 + DAY, { limit: 4 });
    expect(one.new_total).toBe(2);
    expect(newPaths(one)).toEqual(["pub/d.md"]);
    const two = await scan(v, T0 + DAY + 5, { limit: 4, cursor: one.next_cursor });
    expect(seen(two).map((s) => s.path)).toEqual(["secret/x.md", "secret/y.md", "secret/z.md"]);
    expect(newPaths(two)).toEqual(["secret/z.md"]);
    expect(two.new_total).toBe(2);
    expect(two.new_since).toBe(one.new_since);
    expect(two.next_cursor).toBeNull();
  });

  it("a clock that steps back still records a new orphan as new", async () => {
    const v = make();
    await scan(v, T0);
    v.write("pub/d.md", "d");
    const d = await scan(v, T0 - DAY);
    expect(newPaths(d)).toEqual(["pub/d.md"]);
  });

  it("previous_orphans still filters the result, and first-seen covers what is left", async () => {
    const v = make();
    await scan(v, T0);
    v.write("pub/d.md", "d");
    const d = await scan(v, T0 + DAY, { previous_orphans: ["pub/a.md", "pub/b.md"] });
    expect(d.total).toBe(4);
    expect(seen(d).map((s) => s.path)).toEqual(d.orphans);
    expect(d.new_total).toBe(1);
  });
});

describe("find_orphans first-seen ledger ownership", () => {
  it("two callers do not see each other's ledger", async () => {
    const v = make();
    await scan(v, T0, {}, { caller: "alice" });
    v.write("pub/d.md", "d");
    const bob = await scan(v, T0 + DAY, {}, { caller: "bob" });
    expect(bob.new_total).toBe(6);
    expect(bob.new_since).toBeNull();
    const alice = await scan(v, T0 + 2 * DAY, {}, { caller: "alice" });
    expect(newPaths(alice)).toEqual(["pub/d.md"]);
    expect(alice.new_since).toBe(at(T0));
    const firstSeen = (caller: string): number[] =>
      stored(v)
        .filter((r) => r.caller === caller && r.path === "pub/a.md")
        .map((r) => r.first_seen_at);
    expect(firstSeen("alice")).toEqual([T0]);
    expect(firstSeen("bob")).toEqual([T0 + DAY]);
  });

  it("the ledger is keyed on the caller the server observed, not on a name in the arguments", async () => {
    const v = make();
    const r = await v.call(
      "find_orphans",
      { vault: v.id, include_first_seen: true, caller: "alice" },
      { caller: "bob" },
    );
    expect(r.ok).toBe(false);
    expect(stored(v)).toEqual([]);
  });

  it("no identity: the ledger is neither read nor written, and the answer says why", async () => {
    const v = make();
    await scan(v, T0, {}, { caller: "alice" });
    const before = stored(v);
    const d = await scan(v, T0 + DAY, {}, { caller: null });
    expect(d.total).toBe(5);
    expect(d).not.toHaveProperty("first_seen");
    expect(d).not.toHaveProperty("new_total");
    expect(d.first_seen_warning).toMatch(/identified caller/);
    expect(stored(v)).toEqual(before);
  });

  it("a different query keeps its own ledger and does not empty the wider one", async () => {
    const v = make();
    await scan(v, T0);
    const folder = await scan(v, T0 + DAY, { folder: "pub" });
    expect(folder.new_total).toBe(3);
    expect(folder.new_since).toBeNull();
    const whole = await scan(v, T0 + 2 * DAY);
    expect(whole.new_total).toBe(0);
    expect(ledgers(v, "test")).toBe(2);
  });
});

describe("find_orphans first-seen and the read ACL", () => {
  it("unreadable notes never appear and are never counted", async () => {
    const v = make({ acl: { readPaths: ["pub/**"] } });
    const d = await scan(v, T0);
    expect(d.total).toBe(3);
    expect(d.new_total).toBe(3);
    expect(seen(d).map((s) => s.path)).toEqual(["pub/a.md", "pub/b.md", "pub/c.md"]);
    expect(JSON.stringify(d)).not.toContain("secret");
    expect(stored(v).map((r) => r.path)).toEqual(["pub/a.md", "pub/b.md", "pub/c.md"]);
  });

  it("a note that appears in a folder the caller cannot read changes nothing it is told", async () => {
    const v = make(SECRET_RULE);
    await scan(v, T0, {}, NO_SECRET);
    v.write("secret/z.md", "z");
    const d = await scan(v, T0 + DAY, {}, NO_SECRET);
    expect(d.total).toBe(3);
    expect(d.new_total).toBe(0);
    expect(JSON.stringify(d)).not.toContain("secret");
  });

  it("rows recorded under a wider grant are not served under a narrower one, and are dropped", async () => {
    const v = make(SECRET_RULE);
    const wide = await scan(v, T0, {}, WITH_SECRET);
    expect(wide.new_total).toBe(5);
    const narrow = await scan(v, T0 + DAY, {}, NO_SECRET);
    expect(narrow.total).toBe(3);
    expect(narrow.new_total).toBe(0);
    expect(JSON.stringify(narrow)).not.toContain("secret");
    expect(stored(v).map((r) => r.path)).toEqual(["pub/a.md", "pub/b.md", "pub/c.md"]);
  });
});

describe("find_orphans first-seen ledger bounds", () => {
  it("a note that gains a link or is deleted leaves the ledger", async () => {
    const v = make();
    await scan(v, T0);
    v.write("pub/a.md", "[[b]]");
    rmSync(join(v.root, "pub/c.md"));
    await scan(v, T0 + DAY);
    expect(stored(v).map((r) => r.path)).toEqual(["pub/a.md", "secret/x.md", "secret/y.md"]);
  });

  it("a note that is an orphan again after a gap is new again", async () => {
    const v = make();
    await scan(v, T0);
    v.write("pub/a.md", "[[b]]");
    await scan(v, T0 + DAY);
    v.write("pub/a.md", "a");
    const d = await scan(v, T0 + 2 * DAY);
    expect(newPaths(d)).toEqual(["pub/b.md"]);
  });

  it("a caller keeps a bounded number of ledgers: the one unused longest goes first", async () => {
    const v = make();
    for (let i = 0; i <= MAX_LEDGERS_PER_CALLER; i++)
      await scan(v, T0 + i, { exclude: [`nothing-${i}/**`] });
    expect(ledgers(v, "test")).toBe(MAX_LEDGERS_PER_CALLER);
    const oldest = await scan(v, T0 + DAY, { exclude: ["nothing-0/**"] });
    expect(oldest.new_since).toBeNull();
    const kept = await scan(v, T0 + DAY + 1, { exclude: [`nothing-${MAX_LEDGERS_PER_CALLER}/**`] });
    expect(kept.new_total).toBe(0);
  });

  it("a ledger nobody has run for the retention period is removed by any later tracked call", async () => {
    const v = make();
    await scan(v, T0, {}, { caller: "gone" });
    await scan(v, T0 + LEDGER_TTL_MS - 1, {}, { caller: "alice" });
    expect(ledgers(v, "gone")).toBe(1);
    await scan(v, T0 + LEDGER_TTL_MS + 1, {}, { caller: "alice" });
    expect(ledgers(v, "gone")).toBe(0);
    expect(ledgers(v, "alice")).toBe(1);
  });

  it("takes the write lock before its first read, so another writer cannot fail the call", async () => {
    const v = make();
    const begins: string[] = [];
    const exec = v.db.exec.bind(v.db);
    v.db.exec = ((sql: string) => {
      if (sql.startsWith("BEGIN")) begins.push(sql);
      return exec(sql);
    }) as typeof v.db.exec;
    await scan(v, T0);
    expect(begins).toContain("BEGIN IMMEDIATE");
    expect(begins).not.toContain("BEGIN");
  });
});
