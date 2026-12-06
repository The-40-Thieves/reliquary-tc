// explain_answer reads one principal's retrieval log and episodes. The same principal can hold
// grants on several vaults, so both reads must be limited to the vault being explained.
import { afterEach, describe, expect, it } from "vitest";
import { runMigrations } from "../src/db/migrate";
import { EXPERIENTIAL_MIGRATION_FILES, versionOf } from "../src/db/migration-manifest";
import { embeddedSql } from "../src/db/migrations-embedded";
import type { Database } from "../src/db/types";
import { registerM7Tools } from "../src/tools/m7";
import { openMemoryDb } from "./helpers";
import { type M2Vault, makeM2Vault } from "./m2-helpers";

const AT = 1_700_000_000_000;

interface Link {
  chunk_id: string;
  path: string | null;
  query_text: string | null;
  episode_id: string | null;
}

function experientialDb(): Database {
  const db = openMemoryDb();
  runMigrations(
    db,
    EXPERIENTIAL_MIGRATION_FILES.map((f) => ({ version: versionOf(f), sql: embeddedSql(f) })),
  );
  return db;
}

let vault: M2Vault | undefined;
afterEach(() => {
  vault?.cleanup();
  vault = undefined;
});

async function setup(): Promise<{ v: M2Vault; edb: Database; here: string }> {
  const v = makeM2Vault({ files: { "a.md": "# Alpha\n\nalpha body about foxes\n" } });
  vault = v;
  await v.call("index_vault", { vault: "test" });
  const edb = experientialDb();
  registerM7Tools(v.registry, {
    vaultRegistry: v.vaultRegistry,
    embeddingProvider: v.provider,
    reranker: null,
    roles: null,
    edb,
  });
  const chunk = v.db.prepare("SELECT id FROM chunks WHERE path = 'a.md' LIMIT 1").get() as {
    id: string;
  };
  return { v, edb, here: chunk.id };
}

function logRetrieval(
  edb: Database,
  row: { id: string; chunk: string; at: number; query: string; group: string | null },
): void {
  edb
    .prepare(
      `INSERT INTO chunk_retrievals (id, chunk_id, retrieved_at, session_id, surface_type,
         query_text, rank_in_results, caller, event_group)
       VALUES (?, ?, ?, 's1', 'search_vault', ?, 1, 'test', ?)`,
    )
    .run(row.id, row.chunk, row.at, row.query, row.group);
}

function logPolicy(edb: Database, group: string, vaultId: string): void {
  edb
    .prepare(
      "INSERT INTO retrieval_policy (event_group, ts, vault_id, surface_type) VALUES (?, ?, ?, 'search_vault')",
    )
    .run(group, AT, vaultId);
}

function logEpisode(edb: Database, id: string, vaultId: string | null, ts: number): void {
  edb
    .prepare(
      `INSERT INTO agent_episodes (id, ts, vault_id, session_id, caller, channel, episode_type, status)
       VALUES (?, ?, ?, 's1', 'test', 'dispatch', 'tool_call', 'ok')`,
    )
    .run(id, ts, vaultId);
}

async function explain(v: M2Vault, limit?: number): Promise<Link[]> {
  const out = await v.call("explain_answer", {
    vault: "test",
    session_id: "s1",
    ...(limit === undefined ? {} : { limit }),
  });
  if (!out.ok) throw new Error(`explain_answer failed: ${JSON.stringify(out)}`);
  return (out.data as { links: Link[] }).links;
}

describe("explain_answer vault scope", () => {
  it("omits a retrieval recorded for another vault, even when its chunk does not resolve here", async () => {
    const { v, edb, here } = await setup();
    logPolicy(edb, "g-here", "test");
    logPolicy(edb, "g-other", "other");
    logRetrieval(edb, { id: "r1", chunk: here, at: AT - 300, query: "foxes", group: "g-here" });
    logRetrieval(edb, {
      id: "r2",
      chunk: "chunk-in-other-vault",
      at: AT - 200,
      query: "private question asked of the other vault",
      group: "g-other",
    });

    const links = await explain(v);

    expect(links.map((l) => l.chunk_id)).toEqual([here]);
    expect(JSON.stringify(links)).not.toContain("private question");
  });

  it("omits a retrieval with no recorded vault whose chunk does not resolve here", async () => {
    const { v, edb, here } = await setup();
    logRetrieval(edb, { id: "r1", chunk: here, at: AT - 300, query: "foxes", group: null });
    logRetrieval(edb, {
      id: "r2",
      chunk: "chunk-of-unknown-origin",
      at: AT - 200,
      query: "question with no vault on record",
      group: null,
    });

    const links = await explain(v);

    expect(links.map((l) => l.chunk_id)).toEqual([here]);
  });

  it("applies the limit after leaving out retrievals that do not belong to this vault", async () => {
    const { v, edb, here } = await setup();
    logRetrieval(edb, { id: "r1", chunk: here, at: AT - 300, query: "foxes", group: null });
    logRetrieval(edb, {
      id: "r2",
      chunk: "chunk-of-unknown-origin",
      at: AT - 200,
      query: "newer question with no vault on record",
      group: null,
    });

    const links = await explain(v, 1);

    expect(links.map((l) => l.chunk_id)).toEqual([here]);
  });

  it("still reports a deleted chunk when the retrieval was recorded for this vault", async () => {
    const { v, edb } = await setup();
    logPolicy(edb, "g-here", "test");
    logRetrieval(edb, {
      id: "r1",
      chunk: "chunk-that-was-rechunked",
      at: AT - 100,
      query: "foxes",
      group: "g-here",
    });

    const links = await explain(v);

    expect(links).toHaveLength(1);
    expect(links[0]?.path).toBeNull();
  });

  it("does not correlate a retrieval with an episode from another vault", async () => {
    const { v, edb, here } = await setup();
    logPolicy(edb, "g-here", "test");
    logRetrieval(edb, { id: "r1", chunk: here, at: AT - 300, query: "foxes", group: "g-here" });
    logEpisode(edb, "ep_other", "other", AT - 290);

    const links = await explain(v);

    expect(links).toHaveLength(1);
    expect(links[0]?.episode_id).toBeNull();
  });

  it("correlates a retrieval with an episode from this vault", async () => {
    const { v, edb, here } = await setup();
    logPolicy(edb, "g-here", "test");
    logRetrieval(edb, { id: "r1", chunk: here, at: AT - 300, query: "foxes", group: "g-here" });
    logEpisode(edb, "ep_here", "test", AT - 290);

    const links = await explain(v);

    expect(links[0]?.episode_id).toBe("ep_here");
  });
});
