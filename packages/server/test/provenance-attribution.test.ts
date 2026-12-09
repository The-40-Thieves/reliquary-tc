// The attribution fields of the frontmatter stamp (`provenance.stamp.attribution`) and the
// one-author-per-note guard (`provenance.stamp.oneAuthorPerNote`), through dispatch with a real
// recorder: what a created note says about who wrote it, and which later writes are refused.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import { FolderAcl } from "../src/acl";
import { elicitVerifier } from "../src/elicit";
import { type CallerContext, ToolRegistry } from "../src/mcp/registry";
import { provenanceSinkFor } from "../src/provenance/author-guard";
import { ProvenanceStamper, type StampConfig } from "../src/provenance/stamp";
import { registerM1Tools } from "../src/tools/m1";
import { parseNote } from "../src/vault/frontmatter";
import { VaultRegistry } from "../src/vault/registry";
import { provenanceFixture, rowsFor } from "./provenance-helpers";
import { rmTemp } from "./tmp";

const ProvenanceConfigSchema = ServerConfigSchema.shape.provenance;
const VAULT = "test";
const KEY = "obsidian_tc_provenance";
const STAMPED: StampConfig = {
  gitTrailers: false,
  frontmatter: true,
  frontmatterKey: KEY,
  attribution: true,
};
const GUARDED: StampConfig = { ...STAMPED, oneAuthorPerNote: true };
type Who = Partial<CallerContext>;
const ALICE: Who = { caller: "alice", authVerified: true, sessionId: "sess-A" };
const BOB: Who = { caller: "bob", authVerified: true, sessionId: "sess-B" };
const LOCAL: Who = { caller: "stdio" };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function boot(stamp: StampConfig, aclOver: { writePaths?: string[] } = {}) {
  const fx = await provenanceFixture();
  const root = mkdtempSync(join(tmpdir(), "obtc-attr-vault-"));
  cleanups.push(() => {
    rmTemp(root);
    rmTemp(fx.dir);
  });
  const registry = new ToolRegistry({
    verifyElicit: elicitVerifier,
    provenance: provenanceSinkFor(fx.recorder, stamp),
    rootResolver: () => root,
  });
  registerM1Tools(registry, {
    vaultRegistry: new VaultRegistry([{ id: VAULT, name: VAULT, path: root }]),
    version: "test",
    startedAt: 0,
    embeddings: { provider: "ollama", model: "nomic-embed-text" },
    provenanceStamp: new ProvenanceStamper({ db: fx.db, config: stamp }),
  });
  const acl = new FolderAcl({ readOnly: false, defaultScopes: [], rules: [], ...aclOver });
  const call = (name: string, input: Record<string, unknown>, who: Who) =>
    registry.dispatch(
      name,
      { vault: VAULT, ...input },
      {
        caller: "test",
        authenticated: true,
        grantedScopes: new Set(["*"]),
        vaultId: VAULT,
        db: fx.db,
        acl,
        ...who,
      },
    );
  const at = (rel: string) => join(root, rel);
  const read = (rel: string) => readFileSync(at(rel), "utf8");
  const put = (rel: string, content: string) => {
    mkdirSync(dirname(at(rel)), { recursive: true });
    writeFileSync(at(rel), content);
  };
  const records = () => rowsFor(fx.db).length;
  return { root, call, put, read, records };
}

const stampOf = (raw: string) => parseNote(raw).frontmatter?.[KEY] as Record<string, unknown>;
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? "ok" : r.error?.code);
const stampedBy = (principal: string) => `---\n${KEY}:\n  authored_by: ${principal}\n---\nbody\n`;

describe("provenance.stamp config", () => {
  it("leaves attribution and the guard off by default", () => {
    const { stamp } = ProvenanceConfigSchema.parse({});
    expect(stamp).toMatchObject({
      frontmatter: false,
      attribution: false,
      oneAuthorPerNote: false,
    });
  });

  it("refuses attribution without the frontmatter stamp, and the guard without attribution", () => {
    const parse = (stamp: object) => ProvenanceConfigSchema.safeParse({ stamp }).success;
    expect(parse({ attribution: true })).toBe(false);
    expect(parse({ frontmatter: true, oneAuthorPerNote: true })).toBe(false);
    expect(parse({ frontmatter: true, attribution: true, oneAuthorPerNote: true })).toBe(true);
  });
});

describe("attribution fields", () => {
  it("a verified caller is authored_by; the model is only ever a claim", async () => {
    const b = await boot(STAMPED);
    const who = { ...ALICE, claimedProvenance: { model: "model-a" } };
    expect(codeOf(await b.call("write_note", { path: "n.md", content: "x" }, who))).toBe("ok");
    expect(stampOf(b.read("n.md"))).toEqual({
      session: "sess-A",
      principal: "alice",
      model_self_reported: "model-a",
      seq: 1,
      authored_by: "alice",
      source_model_claimed: "model-a",
    });
  });

  it("an unproven caller label never lands under authored_by", async () => {
    const b = await boot(STAMPED);
    await b.call("write_note", { path: "n.md", content: "x" }, LOCAL);
    expect(stampOf(b.read("n.md"))).toEqual({
      principal: "unverified",
      seq: 1,
      authored_by_unverified: "stdio",
    });
  });

  it("without the flag the stamp is the four keys it always was", async () => {
    const b = await boot({ ...STAMPED, attribution: false });
    const who = { ...ALICE, claimedProvenance: { model: "model-a" } };
    await b.call("write_note", { path: "n.md", content: "x" }, who);
    expect(Object.keys(stampOf(b.read("n.md"))).sort()).toEqual([
      "model_self_reported",
      "principal",
      "seq",
      "session",
    ]);
  });

  it("replaces attribution the caller wrote under the stamp key: bob cannot sign as alice", async () => {
    const b = await boot(STAMPED);
    const forged = `---\n${KEY}:\n  authored_by: alice\n  source_model_claimed: m\n---\nx`;
    await b.call("write_note", { path: "n.md", content: forged }, BOB);
    const stamp = stampOf(b.read("n.md"));
    expect(stamp.authored_by).toBe("bob");
    expect(stamp).not.toHaveProperty("source_model_claimed");
  });

  it("keeps a human's own top-level keys byte for byte, same-named ones included", async () => {
    const b = await boot(STAMPED);
    const human = "---\nauthored_by: Mohammed # mine\nsource_model: none\n---\nbody\n";
    await b.call("write_note", { path: "n.md", content: human }, ALICE);
    const raw = b.read("n.md");
    expect(raw.startsWith("---\nauthored_by: Mohammed # mine\nsource_model: none\n")).toBe(true);
    expect(stampOf(raw).authored_by).toBe("alice");
  });

  it("a claimed model cannot break out of its line", async () => {
    const b = await boot(STAMPED);
    const who = { ...ALICE, claimedProvenance: { model: "m\nauthored_by: root" } };
    await b.call("write_note", { path: "n.md", content: "x" }, who);
    const stamp = stampOf(b.read("n.md"));
    expect(stamp.source_model_claimed).toBe("m authored_by: root");
    expect(stamp.authored_by).toBe("alice");
  });
});

describe("one author per note", () => {
  const edits: Array<[string, Record<string, unknown>]> = [
    ["write_note", { path: "n.md", content: "mine now", mode: "overwrite" }],
    ["append_note", { path: "n.md", content: "more" }],
    ["update_frontmatter", { path: "n.md", operation: "set", key: "status", value: "x" }],
    ["delete_note", { path: "n.md" }],
    ["move_note", { from: "n.md", to: "elsewhere.md" }],
    ["copy_note", { from: "other.md", to: "n.md", overwrite: true }],
  ];

  it.each(edits)(
    "refuses %s by a second verified principal, before any write",
    async (tool, input) => {
      const b = await boot(GUARDED);
      await b.call("write_note", { path: "n.md", content: "alice's" }, ALICE);
      b.put("other.md", "plain");
      const before = b.read("n.md");
      const r = await b.call(tool, input, BOB);
      expect(codeOf(r)).toBe("author_collision");
      if (!r.ok) expect(r.error.details).toEqual({ path: "n.md" });
      expect(b.read("n.md")).toBe(before);
      expect(existsSync(join(b.root, "elsewhere.md"))).toBe(false);
      // Only alice's creation is on the chain: a refused call records nothing.
      expect(b.records()).toBe(1);
    },
  );

  it("tells apart two principals that share their first 200 characters", async () => {
    const b = await boot(GUARDED);
    const shared = "p".repeat(200);
    const first: Who = { caller: `${shared}-one`, authVerified: true, sessionId: "sess-1" };
    const second: Who = { caller: `${shared}-two`, authVerified: true, sessionId: "sess-2" };
    await b.call("write_note", { path: "n.md", content: "first's" }, first);
    const r = await b.call("append_note", { path: "n.md", content: "more" }, second);
    expect(codeOf(r)).toBe("author_collision");
    expect(codeOf(await b.call("append_note", { path: "n.md", content: "mine" }, first))).toBe(
      "ok",
    );
  });

  it("guards a stamped note larger than the stamp is parsed from", async () => {
    const b = await boot(GUARDED);
    b.put("big.md", `${stampedBy("alice")}${"x".repeat(1024 * 1024 + 16)}\n`);
    const before = b.read("big.md");
    const r = await b.call("append_note", { path: "big.md", content: "more" }, BOB);
    expect(codeOf(r)).toBe("author_collision");
    expect(b.read("big.md")).toBe(before);
    expect(codeOf(await b.call("append_note", { path: "big.md", content: "mine" }, ALICE))).toBe(
      "ok",
    );
  });

  it("refuses a large note whose frontmatter does not end where the stamp is looked for", async () => {
    const b = await boot(GUARDED);
    b.put(
      "open.md",
      `---\nfiller: ${"x".repeat(1024 * 1024 + 16)}\n${KEY}:\n  authored_by: alice\n---\nbody\n`,
    );
    const r = await b.call("append_note", { path: "open.md", content: "more" }, BOB);
    expect(codeOf(r)).toBe("author_collision");
  });

  it("lets the stamped author keep editing its own note", async () => {
    const b = await boot(GUARDED);
    await b.call("write_note", { path: "n.md", content: "v1" }, ALICE);
    expect(codeOf(await b.call("append_note", { path: "n.md", content: "v2" }, ALICE))).toBe("ok");
    expect(stampOf(b.read("n.md")).authored_by).toBe("alice");
  });

  it("never blocks a caller nobody proved: the local operator edits any note", async () => {
    const b = await boot(GUARDED);
    await b.call("write_note", { path: "n.md", content: "v1" }, ALICE);
    expect(codeOf(await b.call("append_note", { path: "n.md", content: "v2" }, LOCAL))).toBe("ok");
  });

  it("an unstamped note and an unverified stamp belong to no one", async () => {
    const b = await boot(GUARDED);
    b.put("human.md", "---\ntitle: Mine\n---\nbody\n");
    await b.call("write_note", { path: "local.md", content: "x" }, LOCAL);
    expect(codeOf(await b.call("append_note", { path: "human.md", content: "+" }, BOB))).toBe("ok");
    expect(codeOf(await b.call("append_note", { path: "local.md", content: "+" }, BOB))).toBe("ok");
    expect(b.read("human.md")).not.toContain(KEY);
  });

  it("honours a stamp written before the attribution fields existed", async () => {
    const b = await boot(GUARDED);
    b.put("old.md", `---\n${KEY}:\n  principal: alice\n  seq: 3\n---\nbody\n`);
    b.put("anon.md", `---\n${KEY}:\n  principal: unverified\n  seq: 4\n---\nbody\n`);
    expect(codeOf(await b.call("append_note", { path: "old.md", content: "+" }, BOB))).toBe(
      "author_collision",
    );
    expect(codeOf(await b.call("append_note", { path: "anon.md", content: "+" }, BOB))).toBe("ok");
  });

  it("a human who removes the stamp releases the note", async () => {
    const b = await boot(GUARDED);
    b.put("n.md", stampedBy("alice"));
    expect(codeOf(await b.call("append_note", { path: "n.md", content: "+" }, BOB))).toBe(
      "author_collision",
    );
    b.put("n.md", "body\n");
    expect(codeOf(await b.call("append_note", { path: "n.md", content: "+" }, BOB))).toBe("ok");
  });

  it("reading another author's note, or copying from it, is not a collision", async () => {
    const b = await boot(GUARDED);
    b.put("n.md", stampedBy("alice"));
    expect(codeOf(await b.call("read_note", { path: "n.md" }, BOB))).toBe("ok");
    expect(codeOf(await b.call("copy_note", { from: "n.md", to: "copy.md" }, BOB))).toBe("ok");
  });

  it("says nothing about a note the caller may not write: the ACL refusal is what it sees", async () => {
    const b = await boot(GUARDED, { writePaths: ["open/**"] });
    b.put("closed/n.md", stampedBy("alice"));
    const r = await b.call("append_note", { path: "closed/n.md", content: "+" }, BOB);
    expect(codeOf(r)).toBe("acl_denied");
  });

  it("is off unless configured: with attribution alone a second principal still writes", async () => {
    const b = await boot(STAMPED);
    await b.call("write_note", { path: "n.md", content: "v1" }, ALICE);
    expect(codeOf(await b.call("append_note", { path: "n.md", content: "v2" }, BOB))).toBe("ok");
    expect(stampOf(b.read("n.md")).authored_by).toBe("alice");
  });

  it("wires nothing when the guard is off: dispatch gets the recorder itself", async () => {
    const fx = await provenanceFixture();
    cleanups.push(() => rmTemp(fx.dir));
    expect(provenanceSinkFor(fx.recorder, STAMPED)).toBe(fx.recorder);
    expect(provenanceSinkFor(fx.recorder, undefined)).toBe(fx.recorder);
    expect(provenanceSinkFor(fx.recorder, GUARDED)).not.toBe(fx.recorder);
  });
});
