// find_orphans include_attribution and scope_limited (Refs #1333): the last recorded writer and
// write time per orphan on the page, per-group writer counts, and the read ACL over both.
import { afterEach, describe, expect, it } from "vitest";
import { CLOCK0 } from "./provenance-helpers";
import { queryFixture } from "./provenance-query-helpers";

type Fx = Awaited<ReturnType<typeof queryFixture>>;
type Row = Record<string, unknown>;

let open: Fx | undefined;
afterEach(() => {
  open?.cleanup();
  open = undefined;
});

const FILES = {
  "pub/a.md": "a",
  "pub/b.md": "b",
  "pub/c.md": "c",
  "secret/x.md": "x",
  "secret/y.md": "y",
};

async function make(opts: Parameters<typeof queryFixture>[0] = {}): Promise<Fx> {
  open = await queryFixture({ files: FILES, ...opts });
  return open;
}

/** pub/a.md: bob then alice (alice is last). pub/b.md: a stdio agent. pub/c.md: never recorded.
 *  secret/*: mallory only, so her name may reach nobody who cannot read secret/. */
function seed(f: Fx): void {
  f.add({ paths: ["pub/a.md"], verified: { principal: "bob" }, ts: CLOCK0 + 10 });
  f.add({
    paths: ["pub/a.md", "secret/x.md"],
    tool: "append_note",
    verified: { principal: "alice" },
    self_reported: { agent: "daily-job" },
    ts: CLOCK0 + 20,
  });
  f.add({
    paths: ["pub/b.md"],
    unauthenticated: { principal: "local" },
    self_reported: { client: { name: "cli" } },
    ts: CLOCK0 + 30,
  });
  f.add({ paths: ["secret/y.md"], verified: { principal: "mallory" }, ts: CLOCK0 + 40 });
}

async function orphans(f: Fx, input: Row = {}, over = {}): Promise<Row> {
  const r = await f.tv.call("find_orphans", { vault: f.tv.id, ...input }, over);
  expect(r.ok).toBe(true);
  return (r as { data: Row }).data;
}

const byPath = (d: Row): Map<string, Row> =>
  new Map((d.attribution as Row[]).map((a) => [a.path as string, a]));

describe("find_orphans include_attribution", () => {
  it("is absent unless asked for", async () => {
    const f = await make();
    seed(f);
    expect(await orphans(f)).not.toHaveProperty("attribution");
  });

  it("names the last recorded writer and write time, and null when nothing was recorded", async () => {
    const f = await make();
    seed(f);
    const rows = byPath(await orphans(f, { include_attribution: true, folder: "pub" }));
    expect(rows.get("pub/a.md")).toEqual({
      path: "pub/a.md",
      written_at: new Date(CLOCK0 + 20).toISOString(),
      tool: "append_note",
      writer: "alice",
      writer_source: "verified",
      agent: "daily-job",
    });
    expect(rows.get("pub/b.md")).toMatchObject({
      writer: "local",
      writer_source: "unauthenticated",
      agent: "cli",
    });
    expect(rows.get("pub/c.md")).toEqual({
      path: "pub/c.md",
      written_at: null,
      tool: null,
      writer: null,
      writer_source: null,
      agent: null,
    });
  });

  it("covers the returned page only", async () => {
    const f = await make();
    seed(f);
    const d = await orphans(f, { include_attribution: true, limit: 2 });
    expect(d.total).toBe(5);
    expect((d.attribution as Row[]).map((a) => a.path)).toEqual(d.orphans);
    expect(d.attribution).toHaveLength(2);
  });

  it("a note deleted in the last record but present on disk has no writer", async () => {
    const f = await make();
    f.add({ paths: ["pub/a.md"], verified: { principal: "bob" } });
    f.add({
      paths: [{ path: "pub/a.md", before: "aa", after: "absent" }],
      tool: "delete_note",
      verified: { principal: "carol" },
    });
    const rows = byPath(await orphans(f, { include_attribution: true, folder: "pub" }));
    expect(rows.get("pub/a.md")).toMatchObject({ writer: null, written_at: null });
  });

  it("a record that names a path without changing it is not that path's write", async () => {
    const f = await make();
    f.add({ paths: ["pub/a.md"], verified: { principal: "bob" }, ts: CLOCK0 + 10 });
    f.add({
      paths: [
        { path: "pub/a.md", before: "aa", after: "aa" },
        { path: "pub/b.md", before: "absent", after: "aa" },
      ],
      tool: "copy_note",
      verified: { principal: "carol" },
      ts: CLOCK0 + 20,
    });
    const rows = byPath(await orphans(f, { include_attribution: true, folder: "pub" }));
    expect(rows.get("pub/a.md")).toMatchObject({ writer: "bob" });
    expect(rows.get("pub/b.md")).toMatchObject({ writer: "carol", tool: "copy_note" });
  });

  it("group_by adds writer counts per group over the whole result", async () => {
    const f = await make();
    seed(f);
    const d = await orphans(f, { include_attribution: true, group_by: "folder", limit: 1 });
    const groups = new Map((d.groups as Row[]).map((g) => [g.folder as string, g.writers]));
    expect(groups.get("pub")).toEqual([
      { writer: "alice", writer_source: "verified", agent: "daily-job", count: 1 },
      { writer: "local", writer_source: "unauthenticated", agent: "cli", count: 1 },
      { writer: null, writer_source: null, agent: null, count: 1 },
    ]);
    expect(groups.get("secret")).toEqual([
      { writer: "alice", writer_source: "verified", agent: "daily-job", count: 1 },
      { writer: "mallory", writer_source: "verified", agent: null, count: 1 },
    ]);
    expect(d.attribution).toHaveLength(1);
  });

  it("group_by without include_attribution carries no writers", async () => {
    const f = await make();
    seed(f);
    const d = await orphans(f, { group_by: "folder" });
    for (const g of d.groups as Row[]) expect(g).not.toHaveProperty("writers");
  });

  it("says so when the row budget ran out before the chain did", async () => {
    const f = await make({ provenanceMaxScanRows: 1 });
    seed(f);
    const d = await orphans(f, { include_attribution: true, folder: "pub" });
    expect(d.attribution_warning).toMatch(/row budget/);
    expect(byPath(d).get("pub/a.md")).toMatchObject({ writer: null });
  });
});

describe("find_orphans attribution and the read ACL", () => {
  const READ_PUB = { acl: { readPaths: ["pub/**"] } };

  it("a scoped caller gets no row and no writer from outside its grants", async () => {
    const f = await make(READ_PUB);
    seed(f);
    const d = await orphans(f, { include_attribution: true, group_by: "folder" });
    expect((d.attribution as Row[]).map((a) => a.path).sort()).toEqual([
      "pub/a.md",
      "pub/b.md",
      "pub/c.md",
    ]);
    const text = JSON.stringify(d);
    expect(text).not.toContain("mallory");
    expect(text).not.toContain("secret");
    expect((d.groups as Row[]).map((g) => g.folder)).toEqual(["pub"]);
  });

  it("without read:provenance the call succeeds, attribution is omitted and a warning says why", async () => {
    const f = await make();
    seed(f);
    const d = await orphans(
      f,
      { include_attribution: true, group_by: "folder" },
      { grantedScopes: new Set(["read:notes"]) },
    );
    expect(d).not.toHaveProperty("attribution");
    expect(d.attribution_warning).toMatch(/read:provenance/);
    for (const g of d.groups as Row[]) expect(g).not.toHaveProperty("writers");
    expect(JSON.stringify(d)).not.toContain("alice");
    expect(d.total).toBe(5);
  });

  it("a rule-scoped note the caller cannot read is never attributed", async () => {
    const f = await make({
      acl: { rules: [{ glob: "secret/**", scopes: ["read:secret"] }] },
    });
    seed(f);
    const d = await orphans(
      f,
      { include_attribution: true },
      { grantedScopes: new Set(["read:notes", "read:provenance"]) },
    );
    expect(JSON.stringify(d)).not.toContain("mallory");
    expect((d.attribution as Row[]).every((a) => String(a.path).startsWith("pub/"))).toBe(true);
  });
});

describe("find_orphans scope_limited", () => {
  it("is absent for a caller whose read ACL covers the whole vault", async () => {
    const f = await make();
    expect(await orphans(f)).not.toHaveProperty("scope_limited");
  });

  it("is true under a read whitelist", async () => {
    const f = await make({ acl: { readPaths: ["pub/**"] } });
    expect((await orphans(f)).scope_limited).toBe(true);
  });

  it("is true for a caller missing a scope some path declares, absent once it holds it", async () => {
    const f = await make({ acl: { rules: [{ glob: "secret/**", scopes: ["read:secret"] }] } });
    const lacking = await orphans(f, {}, { grantedScopes: new Set(["read:notes"]) });
    expect(lacking.scope_limited).toBe(true);
    const holding = await orphans(f, {}, { grantedScopes: new Set(["read:notes", "read:secret"]) });
    expect(holding).not.toHaveProperty("scope_limited");
  });

  it("says nothing about how much is hidden", async () => {
    const f = await make({ acl: { readPaths: ["pub/**"] } });
    const d = await orphans(f);
    expect(Object.keys(d).sort()).toEqual([
      "next_cursor",
      "orphans",
      "scope_limited",
      "total",
      "truncated",
      "vault",
    ]);
    expect(d.total).toBe(3);
  });
});
