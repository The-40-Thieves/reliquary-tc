// Hosted coordination boards over this server's own HTTP transport (caravanserai design 0004). The
// board host needs Bun (bun:sqlite and Bun's WebSocket upgrade), so this runs here and not in vitest.
//
// Two parts. The board package's conformance suite runs against two of these servers, A and B, with
// the suite's test policy and tokens, every route served through `startHttp`'s `/boards/*` mount: a
// board created on A moves to B the way an operator would. Then a server with real personas checks
// who gets in: the persona's agent, never a token minted for the vault endpoint, never a persona of
// another vault.

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runConformance } from "@the-40-thieves/caravanserai-conformance";
import {
  type BoardHandle,
  type HostDriver,
  mcpAgent,
  type Wake,
  type WakeEvent,
} from "@the-40-thieves/caravanserai-conformance/driver";
import {
  type Knobs,
  THROWING_TOKEN,
  TOKENS,
  testPolicy,
  token,
} from "@the-40-thieves/caravanserai-conformance/policy";
import type { Policy } from "@the-40-thieves/caravanserai-core/board";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { SignJWT } from "jose";
import { FolderAcl } from "../src/acl";
import { buildJwtVerifier } from "../src/auth/jwt-boot";
import { type BoardAccess, personaBoardAccess } from "../src/boards/access";
import { BOARD_MCP_PATH } from "../src/boards/routes";
import { openBoardHost, type StartedBoards } from "../src/boards/start";
import { openDatabase } from "../src/db/open";
import { provisionCacheDb } from "../src/db/provision";
import { ToolRegistry } from "../src/mcp/registry";
import { type HttpHandle, startHttp } from "../src/transports/http";

/** A reliquary-tc HTTP server with a board host mounted at /boards. */
interface Home {
  dir: string;
  boards: StartedBoards;
  http: HttpHandle;
  origin: string;
  locator: (board: string) => string;
  close(): Promise<void>;
}

async function home(
  name: string,
  policy: (board: string) => Policy,
  access: BoardAccess,
): Promise<Home> {
  const dir = mkdtempSync(join(tmpdir(), `reliquary-boards-${name}-`));
  const locator = (board: string) => `https://${name}/boards/${board}`;
  const boards = await openBoardHost({ dir, policy, access, locator });
  const db = await openDatabase(":memory:");
  provisionCacheDb(db);
  const http = await startHttp({
    name: "reliquary-tc",
    version: "0.0.0-test",
    registry: new ToolRegistry({ rootResolver: () => undefined }),
    auth: { mode: "none" } as never,
    db,
    vaultId: "v1",
    acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
    host: "127.0.0.1",
    port: 0,
    boards: { fetch: boards.fetch, websocket: boards.websocket },
  });
  return {
    dir,
    boards,
    http,
    origin: `http://127.0.0.1:${http.port}`,
    locator,
    async close() {
      await http.close();
      await boards.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Looked up through a Map, so a token such as "__proto__" names no agent. */
const TOKEN_AGENTS = new Map<string, string>(Object.entries(TOKENS));

/** The suite's tokens: each names one agent; THROWING_TOKEN's check fails. Every agent is a member. */
const testAccess: BoardAccess = {
  caller(t) {
    if (t === THROWING_TOKEN) return Promise.reject(new Error("token check unavailable"));
    const agent = TOKEN_AGENTS.get(t);
    return Promise.resolve(agent === undefined ? undefined : { agent, persona: agent });
  },
  member: () => true,
};

function handle(
  at: Home,
  board: string,
  key: string,
  move?: () => Promise<BoardHandle>,
): BoardHandle {
  const mcp = new URL(`${at.origin}${BOARD_MCP_PATH}`);
  return {
    board,
    key,
    locator: at.locator(board),
    mcp,
    a2a: new URL(`${at.origin}/boards/${board}/a2a`),
    agentCard: new URL(`${at.origin}/boards/${board}/.well-known/agent-card.json`),
    agent: (name) => mcpAgent(mcp, token(name)),
    withToken: (t) => mcpAgent(mcp, t),
    knobs(k) {
      knobs.set(board, k);
      return Promise.resolve();
    },
    dump() {
      const db = new Database(join(at.dir, `${board}.sqlite`), { readonly: true });
      try {
        const receipts = db.query("SELECT body FROM receipts ORDER BY seq").all() as {
          body: string;
        }[];
        const envelopes = db.query("SELECT envelope FROM messages ORDER BY seq").all() as {
          envelope: string;
        }[];
        return Promise.resolve({
          receipts: receipts.map((r) => r.body),
          envelopes: envelopes.map((e) => e.envelope),
        });
      } finally {
        db.close();
      }
    },
    wake(agent): Promise<Wake> {
      const events: WakeEvent[] = [];
      const stop = at.boards.host.subscribe((e) => {
        if (e.board === board && e.recipient === agent) events.push(e as WakeEvent);
      });
      return Promise.resolve({
        events,
        close: () => {
          stop();
        },
      });
    },
    async home() {
      // The test's own local server at an origin it chose; no request input reaches the URL.
      // nosemgrep
      const res = await fetch(new URL(`/boards/${board}/home`, at.origin));
      if (res.status !== 200) throw new Error(`home record: ${res.status} ${await res.text()}`);
      return res.text();
    },
    async move() {
      if (!move) throw new Error(`this driver does not move boards from ${at.locator(board)}`);
      return move();
    },
  };
}

// Knobs are per board and shared by both homes, so they move with the board.
const knobs = new Map<string, Knobs>();

describe("conformance: boards mounted in reliquary-tc", () => {
  let a: Home | undefined;
  let b: Home | undefined;
  let driver: HostDriver;

  beforeAll(async () => {
    const policy = (board: string) => testPolicy(() => knobs.get(board)) as unknown as Policy;
    const from = await home("a.test", policy, testAccess);
    const to = await home("b.test", policy, testAccess);
    a = from;
    b = to;
    driver = {
      name: "reliquary-tc",
      async board(): Promise<BoardHandle> {
        const { board, key } = await from.boards.host.create();
        return handle(from, board, key, async () => {
          const locator = to.locator(board);
          const moved = await from.boards.host.move(
            board,
            locator,
            await to.boards.host.prepareImport(board),
          );
          await to.boards.host.import(board, moved.export, locator, moved.sealedSeed);
          await from.boards.host.releaseKey(board);
          return handle(to, board, key);
        });
      },
    };
  });

  afterAll(async () => {
    for (const h of [a, b]) await h?.close();
  });

  runConformance(() => driver);
});

const SECRET = "s".repeat(48);
const R = "https://boards.test/mcp";
const RB = "https://boards.test/mcp/boards";

describe("persona access over /boards", () => {
  let at: Home | undefined;
  let board = "";
  const parsed = ServerConfigSchema.parse({
    vaults: [
      { id: "team", path: "/tmp/team" },
      { id: "other", path: "/tmp/other" },
    ],
    auth: { mode: "jwt", jwtSecret: SECRET, resource: R },
    personas: {
      writer: { vaults: ["team"], scopes: ["read:notes", "write:notes"], agent: "codex@cave" },
      elsewhere: { vaults: ["other"], scopes: ["read:notes", "write:notes"], agent: "far@cave" },
    },
    boards: { hosted: [{ id: "01J0000000000000000000000A", vault: "team", folder: "coord" }] },
  });
  const acl = new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] });

  const jwt = (claims: Record<string, unknown>, aud = RB) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ aud, iat: now, exp: now + 600, sub: "someone", ...claims })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(new TextEncoder().encode(SECRET));
  };

  /** A board tool call, raw, so a refusal's status is visible. */
  const ready = async (bearer: string) => {
    if (at === undefined) throw new Error("not started");
    return fetch(`${at.origin}${BOARD_MCP_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ready", arguments: { board } },
      }),
    });
  };

  beforeAll(async () => {
    const verifier = buildJwtVerifier({ ...parsed.auth, audience: RB, resource: RB });
    if (verifier === null) throw new Error("no verifier");
    const hosted = parsed.boards?.hosted ?? [];
    const access = personaBoardAccess(verifier, parsed.personas, hosted, () => acl);
    at = await home("p.test", () => testPolicy(() => undefined) as unknown as Policy, access);
    board = hosted[0]?.id ?? "";
    await at.boards.host.create(board);
  });

  afterAll(async () => {
    await at?.close();
  });

  test("the persona's agent reads the board", async () => {
    if (at === undefined) throw new Error("not started");
    const agent = await mcpAgent(
      new URL(`${at.origin}${BOARD_MCP_PATH}`),
      await jwt({ persona: "writer" }),
    );
    try {
      const call = await agent.call("ready", { board });
      expect(call.error).toBe(false);
    } finally {
      await agent.close();
    }
  });

  test("a token minted for the vault endpoint is refused", async () => {
    expect((await ready(await jwt({ persona: "writer" }, R))).status).toBe(401);
  });

  test("a persona of another vault, or none at all, is refused", async () => {
    expect((await ready(await jwt({ persona: "elsewhere" }))).status).toBe(401);
    expect((await ready(await jwt({ scope: "read:notes" }))).status).toBe(401);
  });

  /** Open the agent's wake stream; resolves "open", or the close code when it is refused. */
  const wake = async (agent: string, bearer: string): Promise<"open" | number> => {
    if (at === undefined) throw new Error("not started");
    const url = `${at.origin.replace("http", "ws")}/boards/${board}/partyline/wake/${agent}?v=1`;
    // Bun's WebSocket takes headers, so the token stays out of the URL.
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${bearer}` } } as never);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        ws.close();
        resolve("open");
      }, 500);
      ws.addEventListener("close", (e) => {
        clearTimeout(timer);
        resolve(e.code);
      });
    });
  };

  test("the wake stream upgrades through the mount for the persona's own agent", async () => {
    expect(await wake("codex@cave", await jwt({ persona: "writer" }))).toBe("open");
  });

  test("the wake stream refuses a vault-endpoint token and another agent's stream", async () => {
    expect(await wake("codex@cave", await jwt({ persona: "writer" }, R))).not.toBe("open");
    expect(await wake("far@cave", await jwt({ persona: "writer" }))).not.toBe("open");
  });

  test("a path under /boards that names nothing is 404", async () => {
    if (at === undefined) throw new Error("not started");
    // The test's own local server at an origin it chose; no request input reaches the URL.
    // nosemgrep
    expect((await fetch(new URL("/boards/nothing/here", at.origin))).status).toBe(404);
  });
});
