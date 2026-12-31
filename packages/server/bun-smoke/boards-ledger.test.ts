// The ledger over a board that a real board host writes: a server booted from its config, an agent
// that sends on the board over HTTP, and a clean stop. Only the git bridge is a stand-in, because it
// lives in Obsidian. The board host needs Bun, so this runs here and not in vitest.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpAgent } from "@the-40-thieves/caravanserai-conformance/driver";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { SignJWT } from "jose";
import { boardResources } from "../src/auth/resource-set";
import { openDatabase } from "../src/db/open";
import { type LedgerGit, readLedger } from "../src/ledger/anchor";
import { openBoardChains, openBoardReceipts } from "../src/ledger/board-receipts";
import * as ledgerGit from "../src/ledger/git";
import { inspectLedger } from "../src/ledger/inspect";
import { parseLedger } from "../src/ledger/line";
import { buildServerRuntime } from "../src/runtime/server-runtime";

const BOARD = "01J0000000000000000000000G";
const SECRET = "s".repeat(48);
const RESOURCE = "https://boards.test/mcp";

const git: LedgerGit = {
  status: async () => ({ staged: [], changed: [], stagedOutside: 0 }),
  stage: async () => {},
  commit: async () => {},
};

let root = "";
let bridge: ReturnType<typeof spyOn> | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "reliquary-boards-ledger-"));
  bridge = spyOn(ledgerGit, "bridgeLedgerGit").mockReturnValue(git);
});
afterEach(() => {
  bridge?.mockRestore();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A port nothing listens on: the config takes no port 0. */
const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer().once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });

/** A server that hosts BOARD for the vault "team" and anchors that vault. */
async function serverConfig() {
  const vault = join(root, "vault");
  mkdirSync(vault);
  const config = ServerConfigSchema.parse({
    vaults: [{ id: "team", path: vault }],
    cacheDir: join(root, "cache"),
    // An empty vault must not download a model.
    embeddings: { provider: "ollama", model: "test-model", dimensions: 8 },
    auth: { mode: "jwt", jwtSecret: SECRET, resource: RESOURCE },
    personas: {
      writer: { vaults: ["team"], scopes: ["read:notes", "write:notes"], agent: "codex@cave" },
    },
    transports: {
      stdio: false,
      http: { enabled: true, host: "127.0.0.1", port: await freePort() },
    },
    boards: { hosted: [{ id: BOARD, vault: "team", folder: "coord" }] },
    ledger: { vaults: ["team"], intervalMinutes: 1440 },
  });
  return { config, vault };
}

/** Creates `count` cards on the board, as the persona "writer". */
async function createCards(port: number, count: number): Promise<void> {
  const bearer = await new SignJWT({ persona: "writer", sub: "someone" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setAudience(boardResources(RESOURCE, BOARD).home)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(new TextEncoder().encode(SECRET));
  const url = new URL(`http://127.0.0.1:${port}/boards/${BOARD}/mcp`);
  const agent = await mcpAgent(url, bearer);
  try {
    for (let n = 1; n <= count; n++) {
      const envelope = {
        v: 1,
        board: BOARD,
        message_id: `01J00000000000000000000M0${n}`,
        recipient: "@board",
        kind: "card.create",
        card: { id: `01J00000000000000000000C0${n}` },
        payload: { title: `Card ${n}: naïve 😀` },
      };
      expect(await agent.call("send", { envelope })).toMatchObject({ error: false });
    }
  } finally {
    await agent.close();
  }
}

test("a clean stop anchors the last receipt of a real board, and the reader hashes every receipt as the board does", async () => {
  const { config, vault } = await serverConfig();
  const runtime = await buildServerRuntime(config, join(root, "config.json"));
  try {
    await createCards(config.transports.http.port, 4);
    // As a round of a running server reads it: the host has the file open for writing.
    const live = await openBoardChains(config, "team");
    expect(live.chains.map((c) => [c.chain, c.head()?.seq])).toEqual([[`board:${BOARD}`, 4]]);
    live.close();
    expect(readLedger(vault)).toBe("");
  } finally {
    await runtime.close("test");
  }

  const path = join(config.cacheDir, "boards", `${BOARD}.sqlite`);
  const db = await openDatabase(path, undefined, { readonly: true });
  const rows = db.prepare("SELECT seq, hash, body FROM receipts ORDER BY seq").all() as {
    seq: number;
    hash: string;
    body: string;
  }[];
  db.close?.();
  expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
  const receipts = await openBoardReceipts(path);
  if (receipts === undefined) throw new Error("no board file");
  const last = rows.at(-1);
  if (last === undefined) throw new Error("no receipt");
  try {
    expect(receipts.head(JSON.parse(last.body).key)).toEqual({ seq: last.seq, hash: last.hash });
    for (const { seq, body } of rows.slice(1)) {
      expect(receipts.recordAt(seq - 1)).toEqual({ hash: JSON.parse(body).prev });
    }
  } finally {
    receipts.close();
  }

  const anchors = parseLedger(readLedger(vault)).lines;
  expect(anchors).toMatchObject([
    { chain: `board:${BOARD}`, head_seq: last.seq, head_hash: last.hash },
  ]);
  const inspection = await inspectLedger(config, "team");
  expect(inspection).toMatchObject({ ok: true, report: { checked: 1, unknown: {}, issues: [] } });

  // Nothing of the server or of the check holds the board's file any more.
  rmSync(path);
  expect(existsSync(path)).toBe(false);
}, 60_000);
