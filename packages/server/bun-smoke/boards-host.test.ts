// Hosted coordination boards over this server's own HTTP transport (caravanserai design 0004). The
// board host needs Bun (bun:sqlite and Bun's WebSocket upgrade), so this runs here and not in vitest.
//
// Two parts. The board package's conformance suite runs against two of these servers, A and B, with
// the suite's test policy and tokens, every route served through `startHttp`'s `/boards/*` mount: a
// board created on A moves to B the way an operator would. Then a server with real personas checks
// who gets in: the persona's agent, never a token minted for the vault endpoint, never a persona of
// another vault.

import { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { runConformance } from "@the-40-thieves/caravanserai-conformance";
import {
  type BoardHandle,
  type HostDriver,
  mcpAgent,
  OPTIONAL_HOOKS,
  type Wake,
  type WakeEvent,
} from "@the-40-thieves/caravanserai-conformance/driver";
import {
  boardToken,
  boardTokenOf,
  type Knobs,
  THROWING_TOKEN,
  TOKENS,
  testPolicy,
  token,
} from "@the-40-thieves/caravanserai-conformance/policy";
import type { Policy } from "@the-40-thieves/caravanserai-core/board";
import { SENT_KINDS, standalonePolicy } from "@the-40-thieves/caravanserai-standalone/policy";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { SignJWT } from "jose";
import { FolderAcl } from "../src/acl";
import { hashPassword } from "../src/auth/as-password";
import { BOARD_KEY_FILE_PREFIX, boardKeyStore } from "../src/auth/board-keys";
import { buildBoardsVerifier } from "../src/auth/jwt-boot";
import { ensureKeysDir } from "../src/auth/key-files";
import { authKeysDir } from "../src/auth/registry-markers";
import { allBoardResources, boardResources } from "../src/auth/resource-set";
import type { TokenVerifier } from "../src/auth/verifier";
import { type BoardAccess, boardEdges, personaBoardAccess } from "../src/boards/access";
import { openBoardHost, startBoards } from "../src/boards/start";
import { openDatabase } from "../src/db/open";
import { provisionAuthDb } from "../src/db/provision";
import type { MetricsRecorder } from "../src/metrics/registry";
import type { TransportsWiring } from "../src/runtime/transport-wiring";
import { Jar, PASSWORD } from "../test/as-operator-harness";
import {
  askConsent,
  boot as bootServer,
  browserAt,
  CLIENT,
  claim,
  httpOnly,
  ORIGIN as origin,
  withAs,
} from "./boards-boot";
import { type Home, home, mcpAt } from "./boards-home";

/** Looked up through a Map, so a token such as "__proto__" names no agent. */
const TOKEN_AGENTS = new Map<string, string>(Object.entries(TOKENS));

/** The persona a suite token for one board gives its caller: a member of that board only. */
const onlyOn = (board: string) => `only:${board}`;

/** The suite's tokens: each names one agent; THROWING_TOKEN's check fails. Every agent is a member
 *  of every board, except with a token made for one board. */
const testAccess: BoardAccess = {
  caller(t) {
    if (t === THROWING_TOKEN) return Promise.reject(new Error("token check unavailable"));
    const bound = boardTokenOf(t);
    if (bound !== undefined)
      return Promise.resolve({ agent: bound.agent, persona: onlyOn(bound.board) });
    const agent = TOKEN_AGENTS.get(t);
    return Promise.resolve(agent === undefined ? undefined : { agent, persona: agent });
  },
  member: ({ persona }, board) => !persona.startsWith("only:") || persona === onlyOn(board),
  mayWrite: () => true,
};

function handle(
  at: Home,
  board: string,
  key: string,
  move?: () => Promise<BoardHandle>,
): BoardHandle {
  const mcp = mcpAt(at, board);
  /** Calls `seen` from the host's own publish. */
  const watch = (agent: string, seen: (event: WakeEvent) => void) => {
    const stop = at.boards.host.subscribe((e) => {
      if (e.board === board && e.recipient === agent) seen(e as WakeEvent);
    });
    return Promise.resolve({
      close: () => {
        stop();
      },
    });
  };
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
    async wake(agent): Promise<Wake> {
      const events: WakeEvent[] = [];
      return { events, ...(await watch(agent, (e) => events.push(e))) };
    },
    onWake: watch,
    holdCascades() {
      knobs.set(board, { ...knobs.get(board), hold_cascades: true });
      return Promise.resolve();
    },
    boardToken: (agent) => Promise.resolve(boardToken(agent, board)),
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

  // A case whose optional hook is missing is skipped, so without this a hook the suite gains later
  // would go unnoticed.
  test("the driver has every optional hook", async () => {
    const board = await driver.board();
    expect(OPTIONAL_HOOKS.filter((hook) => board[hook] === undefined)).toEqual([]);
  });

  runConformance(() => driver);
});

/** What startBoards needs of a server configured to host one board of the vault "team". */
async function hosting(cacheDir: string, ...boards: { id: string; approval?: string[] }[]) {
  const resource = "https://boards.test/mcp";
  const config = ServerConfigSchema.parse({
    cacheDir,
    vaults: [{ id: "team", path: "/tmp/team" }],
    auth: { mode: "jwt", jwtSecret: "s".repeat(48), resource },
    boards: { hosted: boards.map((board) => ({ vault: "team", folder: "coord", ...board })) },
  });
  const ids = boards.map((board) => board.id);
  const verifier = buildBoardsVerifier(config.auth, allBoardResources(resource, ids));
  if (verifier === null) throw new Error("no verifier");
  const authDb = await openDatabase(":memory:");
  provisionAuthDb(authDb);
  return { config, verifier, authDb, aclFor: () => undefined };
}

describe("starting the configured boards", () => {
  const id = "01J0000000000000000000000D";
  let cacheDir = "";
  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "reliquary-boards-start-"));
  });
  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  // `card.expire` is the board's own and `card.notify` only an edge: neither is ever sent.
  test.each(["card.unknown", "card.expire", "card.notify", "*"])(
    "refuses the approval kind %s, and names the board and the kinds there are",
    async (kind) => {
      const options = await hosting(cacheDir, { id, approval: ["message", kind] });
      const refused = await startBoards(options).then(
        (started) => started.close().then(() => "started"),
        String,
      );
      expect(refused).toContain(`board ${id}: approval names ${JSON.stringify(kind)},`);
      expect(refused).toEndWith(SENT_KINDS.join(", "));
      expect(readdirSync(cacheDir)).toEqual([]);
    },
  );

  test("takes every kind an agent sends, and traces with the server's tracer", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const options = await hosting(cacheDir, { id, approval: [...SENT_KINDS] });
    const started = await startBoards({ ...options, tracer: provider.getTracer("test") });
    try {
      expect(started.host.has(id)).toBe(true);
      const envelope = { v: 1, board: id, message_id: "m", recipient: "@board" };
      await started.host.send("codex@cave", envelope);
      expect(exporter.getFinishedSpans().map((s) => s.name)).toContain("caravanserai.board.send");
    } finally {
      await started.close();
      await provider.shutdown();
    }
  });
});

describe("a configured board whose database is gone", () => {
  const id = "01J0000000000000000000000D";
  const other = "01J0000000000000000000000G";
  let cacheDir = "";
  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "reliquary-boards-gone-"));
  });
  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  /** Starts a server for both boards and closes it: the ones it had, and what it reported. */
  const start = async () => {
    const errors: string[] = [];
    const options = await hosting(cacheDir, { id }, { id: other });
    const onError = (error: unknown, during: string) => errors.push(`${during}: ${String(error)}`);
    const started = await startBoards({ ...options, onError });
    const served = [id, other].filter((board) => started.host.has(board));
    await started.close();
    return { served, errors };
  };

  test("is reported with its key and database, and the other boards start", async () => {
    expect(await start()).toEqual({ served: [id, other], errors: [] });
    const db = join(cacheDir, "boards", `${id}.sqlite`);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(db + suffix, { force: true });
    const key = join(authKeysDir(cacheDir), `${BOARD_KEY_FILE_PREFIX}${id}.key`);
    const seed = readFileSync(key, "utf8");
    const { served, errors } = await start();
    expect(served).toEqual([other]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toStartWith(`board ${id}: `);
    for (const named of [key, db]) expect(errors[0]).toContain(named);
    expect(readFileSync(key, "utf8")).toBe(seed);
    // As the report says: without the key a new board is created.
    rmSync(key);
    expect(await start()).toEqual({ served: [id, other], errors: [] });
  });
});

describe("a server booted from a config with a board", () => {
  const id = "01J0000000000000000000000E";
  const { home: atHome, mcp } = boardResources(`${origin}/mcp`, id);
  /** To read, to send, and what the vault's rule for the board's folder asks for. */
  const SCOPES = ["read:notes", "write:notes", "read:coord"];
  let root = "";
  let wiring: TransportsWiring | undefined;
  let metrics: MetricsRecorder | undefined;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "reliquary-boards-boot-"));
  });
  afterEach(async () => {
    await wiring?.close();
    wiring = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  /** Boot through `wireTransports` as `serve` does, with `auth`; the server's local origin. `password`
   *  is the operator's hash: without one nobody can sign in. */
  const boot = async (auth: Record<string, unknown>, password = "none", http = true) => {
    const transports = await httpOnly();
    transports.http.enabled = http;
    const config = ServerConfigSchema.parse({
      cacheDir: root,
      vaults: [{ id: "team", path: root }],
      auth: { mode: "jwt", resource: `${origin}/mcp`, ...auth },
      acl: { rules: [{ glob: "coord/**", scopes: ["read:coord"] }] },
      transports,
      personas: {
        writer: { vaults: ["team"], scopes: SCOPES, agent: "codex@cave" },
        unruled: { vaults: ["team"], scopes: SCOPES.slice(0, 2), agent: "other@cave" },
      },
      boards: { hosted: [{ id, vault: "team", folder: "coord" }] },
    });
    if (config.auth.as?.enabled) await claim(config, password);
    const booted = await bootServer(config);
    ({ wiring, metrics } = booted);
    return booted.at;
  };

  test("its authorization server issues for the board, and its MCP endpoint names its metadata", async () => {
    const at = await boot({ as: withAs });
    /** Where authorize sends a request for `resource`: on to sign in, or back with an error. */
    const asked = async (resource: string) => {
      const query = new URLSearchParams({
        ...CLIENT,
        response_type: "code",
        code_challenge: "c".repeat(43),
        code_challenge_method: "S256",
        scope: "read:notes",
        resource,
      });
      const res = await fetch(`${at}/oauth/authorize?${query}`, { redirect: "manual" });
      const to = new URL(res.headers.get("location") ?? "", at);
      return to.searchParams.get("error") ?? to.pathname;
    };
    expect(await asked(mcp)).toBe("/oauth/login");
    expect(await asked(atHome)).toBe("/oauth/login");
    const unknown = boardResources(origin, "01J0000000000000000000000F").mcp;
    expect(await asked(unknown)).toBe("invalid_target");

    const res = await fetch(`${at}/boards/${id}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${origin}/.well-known/oauth-protected-resource/boards/${id}/mcp"`,
    );
  });

  /** What `boot` writes to stderr about the boards. */
  const reports = async (...args: Parameters<typeof boot>) => {
    const lines: string[] = [];
    const written = spyOn(process.stderr, "write").mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
    try {
      const at = await boot(...args);
      return { at, lines: lines.filter((line) => line.startsWith("[boards]")) };
    } finally {
      written.mockRestore();
    }
  };

  test("it says that it serves no board with HTTP off", async () => {
    const { lines } = await reports({ jwtSecret: "s".repeat(48) }, undefined, false);
    expect(lines).toEqual([
      "[boards] transports.http is off, so the configured boards are not served\n",
    ]);
    expect(readdirSync(root)).not.toContain("boards");
  });

  test("while auth.db is lost a client keeps its tokens, and it uses them once the file is back", async () => {
    const authDb = join(root, "auth.db");
    const password = await hashPassword(PASSWORD);
    /** Boots, and what a client that has `refresh_token` and a board's address is told. */
    const told = async (refresh_token?: string) => {
      const { at, lines } = await reports({ as: withAs }, password);
      const browser = browserAt(at);
      const post = (url: string, body: string | URLSearchParams) =>
        browser.app.request(url, { method: "POST", body });
      const form = { ...CLIENT, grant_type: "refresh_token", resource: mcp };
      const token = refresh_token
        ? await post(`${origin}/oauth/token`, new URLSearchParams({ ...form, refresh_token }))
        : undefined;
      const statuses: Record<string, number> = {};
      for (const path of ["home", ".well-known/agent-card.json"])
        statuses[path] = (await browser.app.request(`${atHome}/${path}`)).status;
      for (const path of ["mcp", "a2a"])
        statuses[path] = (await post(`${atHome}/${path}`, "{}")).status;
      return { browser, lines, statuses, token };
    };
    const served = { home: 200, ".well-known/agent-card.json": 200, mcp: 401, a2a: 401 };

    const first = await told();
    expect(first).toMatchObject({ lines: [], statuses: served });
    const asked = await askConsent(first.browser, new Jar(), mcp, SCOPES);
    const { refresh_token } = await asked.redeem(await asked.approve("writer"));
    await wiring?.close();
    // Closed, auth.db is one file.
    const saved = readFileSync(authDb);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(authDb + suffix, { force: true });

    const lost = await told(refresh_token);
    expect(lost.lines).toEqual([expect.stringContaining("until auth.db is restored")]);
    expect(lost.statuses).toEqual({
      home: 503,
      ".well-known/agent-card.json": 503,
      mcp: 503,
      a2a: 503,
    });
    expect(lost.token?.status).toBe(500);
    expect(await lost.token?.json()).toMatchObject({ error: "server_error" });
    await wiring?.close();
    expect(readdirSync(root)).not.toContain("auth.db");

    writeFileSync(authDb, saved);
    const back = await told(refresh_token);
    expect(back).toMatchObject({ lines: [], statuses: served, token: { status: 200 } });
  }, 20_000);

  test("a refused token at a board is counted with those of /mcp", async () => {
    const at = await boot({ jwtSecret: "s".repeat(48) });
    const headers = { authorization: "Bearer x" };
    for (const path of ["/mcp", `/boards/${id}/mcp`, `/boards/${id}/a2a`]) {
      expect((await fetch(`${at}${path}`, { method: "POST", headers, body: "{}" })).status).toBe(
        401,
      );
    }
    expect(await metrics?.metrics()).toContain(
      'reliquary_tc_auth_rejections_total{reason="malformed"} 3',
    );
  });

  test("a client that knows only the MCP address signs in there and uses the board", async () => {
    const at = await boot({ as: withAs }, await hashPassword(PASSWORD));
    const browser = browserAt(at);
    const { request } = browser.app;

    const refused = await request(mcp, { method: "POST", body: "{}" });
    const named = /resource_metadata="([^"]+)"/.exec(refused.headers.get("www-authenticate") ?? "");
    const document = (await (await request(named?.[1] ?? "")).json()) as {
      resource: string;
      scopes_supported: string[];
    };
    expect(document).toMatchObject({
      resource: mcp,
      authorization_servers: [origin],
      scopes_supported: SCOPES,
    });
    const wellKnown = `${origin}/.well-known/oauth-protected-resource/boards`;
    expect(await (await request(`${wellKnown}/${id}`)).json()).toMatchObject({ resource: atHome });
    expect((await request(`${wellKnown}/01J0000000000000000000000F`)).status).toBe(404);

    const asked = await askConsent(
      browser,
      new Jar(),
      document.resource,
      document.scopes_supported,
    );
    expect(asked.page.text).toContain('<option value="writer"');
    expect(asked.page.text).not.toContain('<option value="unruled"');
    expect((await asked.approve("unruled")).status).toBe(400);
    const { access_token } = await asked.redeem(await asked.approve("writer"));

    const agent = await mcpAgent(new URL(`${at}/boards/${id}/mcp`), access_token);
    try {
      const who = await agent.call("whoami", { board: id });
      expect(who).toMatchObject({ error: false, out: { agent: "codex@cave" } });
    } finally {
      await agent.close();
    }
  });

  test.each([
    ["an authorization server", { as: withAs }],
    ["a key set", { jwks: { keys: [] } }],
  ])("with only %s, a shared-secret token is a bad token", async (_what, auth) => {
    const at = await boot(auth);
    const bearer = await new SignJWT({ aud: atHome, sub: "someone", persona: "writer" })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode("s".repeat(48)));
    for (const endpoint of ["mcp", "a2a", "partyline/wake/codex@cave?v=1"]) {
      const res = await fetch(`${at}/boards/${id}/${endpoint}`, {
        method: endpoint.startsWith("partyline") ? "GET" : "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        ...(endpoint.startsWith("partyline") ? {} : { body: "{}" }),
      });
      expect([endpoint, res.status]).toEqual([endpoint, 401]);
    }
  });

  test("answers the inbox calls that wait when it closes", async () => {
    const at = await boot({ jwtSecret: "s".repeat(48) });
    const bearer = await new SignJWT({ aud: mcp, sub: "someone", persona: "writer" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode("s".repeat(48)));
    let answered = 0;
    const waiting = [1, 2, 3].map(async (n) => {
      const res = await fetch(`${at}/boards/${id}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: n,
          method: "tools/call",
          params: { name: "inbox", arguments: { board: id, wait_ms: 50_000 } },
        }),
      });
      answered += 1;
      return res.json();
    });
    await Bun.sleep(500);
    expect(answered).toBe(0);
    const began = performance.now();
    await wiring?.close();
    expect(performance.now() - began).toBeLessThan(5_000);
    const pages = [1, 2, 3].map((n) => ({ id: n, result: { structuredContent: { items: [] } } }));
    expect(await Promise.all(waiting)).toMatchObject(pages);
  }, 10_000);
});

describe("a configured board whose import is not finished", () => {
  const id = "01J0000000000000000000000B";
  const locator = `https://boards.test/boards/${id}`;
  const dirs: string[] = [];
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), "reliquary-boards-import-"));
    dirs.push(dir);
    return dir;
  };
  const open = (name: string, dir: string, keysDir: string) =>
    openBoardHost({
      dir,
      policy: () => testPolicy(() => undefined) as unknown as Policy,
      access: testAccess,
      locator: (board) => `https://${name}/boards/${board}`,
      keys: boardKeyStore(keysDir),
    });

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  // "prepared": no import was tried. The rest is what a crash leaves once the import has begun: its
  // marker, and a key file with nothing, part or all of the key in it.
  type Left = "prepared" | "empty key" | "part of a key" | "whole key";
  const LEFT: Left[] = ["prepared", "empty key", "part of a key", "whole key"];

  /** A server configured to host `id`, whose move here stopped as `left` says. */
  const stopped = async (left: Left) => {
    const cacheDir = temp();
    const dir = join(cacheDir, "boards");
    const keysDir = authKeysDir(cacheDir);
    const options = await hosting(cacheDir, { id });

    const fromKeys = join(temp(), "auth-keys");
    const from = await open("a.test", temp(), fromKeys);
    const { key } = await from.host.create(id);
    const prepared = await open("boards.test", dir, keysDir);
    const moved = await from.host.move(id, locator, await prepared.host.prepareImport(id));
    await prepared.close();
    await from.close();
    const name = `${BOARD_KEY_FILE_PREFIX}${id}.key`;
    const keyFile = join(keysDir, name);
    if (left !== "prepared") {
      const whole = readFileSync(join(fromKeys, name), "utf8");
      const held = { "empty key": "", "part of a key": whole.slice(0, 20), "whole key": whole };
      ensureKeysDir(keysDir, { create: true });
      writeFileSync(keyFile, held[left], { mode: 0o600 });
      writeFileSync(join(dir, `${id}.importing`), "", { mode: 0o600 });
    }

    const unfinished: string[] = [];
    const start = () => {
      unfinished.length = 0;
      return startBoards({
        ...options,
        onError: (error) => {
          if (String(error).includes("import of this board is not finished"))
            unfinished.push(String(error));
        },
      });
    };
    return { key, moved, keyFile, importFile: join(dir, `${id}.import`), start, unfinished };
  };

  test.each(LEFT)("can still be imported after a server start: %s", async (left) => {
    const { key, moved, start, unfinished } = await stopped(left);
    const server = await start();
    try {
      expect(server.host.has(id)).toBe(false);
      expect(unfinished).toHaveLength(1);
      const taken = await server.host.import(id, moved.export, locator, moved.sealedSeed);
      expect(taken.key).toBe(key);
    } finally {
      await server.close();
    }

    // Imported, it is served at the next start like any other board.
    const again = await start();
    const served = again.host.has(id);
    await again.close();
    expect({ served, unfinished }).toEqual({ served: true, unfinished: [] });
  });

  test.each(LEFT)("is created anew once the files the report names are gone: %s", async (left) => {
    const { keyFile, importFile, start, unfinished } = await stopped(left);
    await (await start()).close();
    const named = [importFile, keyFile].filter((file) => unfinished[0]?.includes(file));
    expect(named).toEqual(left === "whole key" ? [importFile, keyFile] : [importFile]);

    // With only some of them gone, the server still starts, and still leaves the board alone.
    for (const file of named) {
      const server = await start();
      const has = server.host.has(id);
      await server.close();
      expect({ has, reports: unfinished.length }).toEqual({ has: false, reports: 1 });
      rmSync(file);
    }
    const server = await start();
    const has = server.host.has(id);
    await server.close();
    expect({ has, unfinished }).toEqual({ has: true, unfinished: [] });
  });
});

const SECRET = "s".repeat(48);
const R = "https://boards.test/mcp";

describe("persona access over /boards", () => {
  let at: Home | undefined;
  let board = "";
  /** A board of the vault "other". */
  const far = "01J0000000000000000000000C";
  const near = "01J0000000000000000000000A";
  const RB = allBoardResources(R, [near, far]);
  /** The subject of tokens these tests treat as issued by the authorization server. */
  const AS = "as-issued";
  const parsed = ServerConfigSchema.parse({
    vaults: [
      { id: "team", path: "/tmp/team" },
      { id: "other", path: "/tmp/other" },
    ],
    auth: { mode: "jwt", jwtSecret: SECRET, resource: R },
    personas: {
      writer: { vaults: ["team"], scopes: ["read:notes", "write:notes"], agent: "codex@cave" },
      elsewhere: { vaults: ["other"], scopes: ["read:notes", "write:notes"], agent: "far@cave" },
      both: {
        vaults: ["team", "other"],
        scopes: ["read:notes", "write:notes"],
        agent: "both@cave",
      },
      narrow: {
        vaults: ["team"],
        scopes: ["read:notes", "write:notes"],
        agent: "narrow@cave",
        board: { to: ["codex@cave"] },
      },
    },
    boards: {
      hosted: [
        { id: near, vault: "team", folder: "coord" },
        { id: far, vault: "other", folder: "coord" },
      ],
    },
  });
  const acl = new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] });

  const jwt = (claims: Record<string, unknown>, aud: string | string[] = RB) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ aud, iat: now, exp: now + 600, sub: "someone", ...claims })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(new TextEncoder().encode(SECRET));
  };

  /** A board tool call, raw, so a refusal's status is visible. */
  const ready = async (bearer: string, on = board) => {
    if (at === undefined) throw new Error("not started");
    return fetch(mcpAt(at, on), {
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
        params: { name: "ready", arguments: { board: on } },
      }),
    });
  };

  beforeAll(async () => {
    const verifier = buildBoardsVerifier(parsed.auth, RB);
    if (verifier === null) throw new Error("no verifier");
    const hosted = parsed.boards?.hosted ?? [];
    const issued: TokenVerifier = {
      async verify(t) {
        const id = await verifier.verify(t);
        return id.caller === AS ? { ...id, keyPurpose: "as" } : id;
      },
    };
    const access = personaBoardAccess(issued, R, parsed.personas, hosted, () => acl);
    const policy = (id: string): Policy => {
      const spec = hosted.find((b) => b.id === id);
      const edges = spec ? boardEdges(spec, parsed.personas, () => acl) : [];
      return standalonePolicy({ edges, peers: [] });
    };
    at = await home("p.test", policy, access);
    board = hosted[0]?.id ?? "";
    for (const { id } of hosted) await at.boards.host.create(id);
  });

  afterAll(async () => {
    await at?.close();
  });

  test("the persona's agent reads the board", async () => {
    if (at === undefined) throw new Error("not started");
    const agent = await mcpAgent(mcpAt(at, board), await jwt({ persona: "writer" }));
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

  /** The arguments of a `send` that creates card `01J000000000000000000001${n}`. */
  const create = (n: string, payload: Record<string, unknown> = {}) => ({
    envelope: {
      v: 1,
      board,
      message_id: `01J000000000000000000000${n}`,
      recipient: "@board",
      kind: "card.create",
      card: { id: `01J000000000000000000001${n}` },
      payload: { title: n, ...payload },
    },
  });

  test("a writer names the agents it may message on a card, and no other", async () => {
    if (at === undefined) throw new Error("not started");
    const url = mcpAt(at, board);
    const writer = await mcpAgent(url, await jwt({ persona: "writer" }));
    const narrow = await mcpAgent(url, await jwt({ persona: "narrow" }));
    const refused = { error: true, out: { error: "no_edge" } };
    try {
      const reviewed = create("1A", { reviewer: "both@cave" });
      expect(await writer.call("send", reviewed)).toMatchObject({ error: false });
      const handoff = {
        ...reviewed.envelope,
        message_id: "01J0000000000000000000002A",
        kind: "card.handoff",
        card: { ...reviewed.envelope.card, generation: 1 },
        payload: { to: "narrow@cave" },
      };
      expect(await writer.call("send", { envelope: handoff })).toMatchObject({ error: false });
      // `board.to` of the persona "narrow" names codex@cave only.
      const inside = create("1B", { reviewer: "codex@cave" });
      expect(await narrow.call("send", inside)).toMatchObject({ error: false });
      const outside = create("1C", { reviewer: "both@cave" });
      expect(await narrow.call("send", outside)).toMatchObject(refused);
      expect(await narrow.call("whoami", { board })).toMatchObject({
        out: {
          edges: [
            { action: "send:*", resource: "@board" },
            { action: "send:card.notify", resource: "codex@cave" },
            { action: "send:message", resource: "codex@cave" },
          ],
          complete: true,
        },
      });
    } finally {
      await writer.close();
      await narrow.close();
    }
  });

  test("an AS token narrowed to reading reads the board but creates no card", async () => {
    if (at === undefined) throw new Error("not started");
    const url = mcpAt(at, board);
    const as = { sub: AS, persona: "writer", vault: "team" };
    const reader = await mcpAgent(url, await jwt({ ...as, scope: "read:notes" }));
    const writer = await mcpAgent(url, await jwt({ ...as, scope: "read:notes write:notes" }));
    const cards = async () => JSON.stringify((await reader.call("ready", { board })).out);
    try {
      const refused = await reader.call("send", create("0A"));
      expect(refused).toMatchObject({ error: true, out: { error: "no_edge" } });
      expect(await cards()).not.toContain("0000010A");
      // The same call with the write scope kept is what the refusal took away.
      expect(await writer.call("send", create("0B"))).toMatchObject({ error: false });
      expect(await cards()).toContain("0000010B");
      // whoami agrees with those two answers, and the other reads are the agent's.
      const readerIs = await reader.call("whoami", { board });
      expect(readerIs).toMatchObject({ out: { agent: "codex@cave", edges: [], complete: true } });
      const writerIs = await writer.call("whoami", { board });
      const toBoard = { action: "send:*", resource: "@board" };
      expect(writerIs.out).toMatchObject({ edges: expect.arrayContaining([toBoard]) });
      const card_id = create("0B").envelope.card.id;
      const got = await reader.call("get_card", { board, card_id });
      expect(got).toMatchObject({ error: false, out: { id: card_id } });
      expect(JSON.stringify((await reader.call("list_cards", { board })).out)).toContain(card_id);
    } finally {
      await reader.close();
      await writer.close();
    }
  });

  /** Open the agent's wake stream; resolves "open" when it still is after `ms`, else its close code. */
  const wake = async (
    agent: string,
    bearer: string,
    ms = 500,
    on = board,
  ): Promise<"open" | number> => {
    if (at === undefined) throw new Error("not started");
    const url = `${at.origin.replace("http", "ws")}/boards/${on}/partyline/wake/${agent}?v=1`;
    // Bun's WebSocket takes headers, so the token stays out of the URL.
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${bearer}` } } as never);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        ws.close();
        resolve("open");
      }, ms);
      ws.addEventListener("close", (e) => {
        clearTimeout(timer);
        resolve(e.code);
      });
    });
  };

  /** What a token of the agent both@cave gets at each endpoint of the board `on`. */
  const seen = async (bearer: string, on: string) => {
    if (at === undefined) throw new Error("not started");
    // The test's own local server at an origin it chose; no request input reaches the URL.
    // nosemgrep
    const a2a = await fetch(new URL(`/boards/${on}/a2a`, at.origin), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} }),
    });
    return {
      mcp: (await ready(bearer, on)).status,
      a2a: a2a.status,
      wake: (await wake("both@cave", bearer, 300, on)) === "open",
    };
  };

  test("a token opens the endpoints its address is good at, wake stream included", async () => {
    const all = { mcp: 200, a2a: 200, wake: true };
    const none = { mcp: 401, a2a: 401, wake: false };
    const mcpOnly = { ...none, mcp: 200 };
    const { home: atHome, mcp } = boardResources(R, board);
    const table: [string, typeof all][] = [
      [mcp, mcpOnly],
      [atHome, all],
      [R, none],
      [`${R}/boards`, none],
    ];
    for (const [aud, opens] of table) {
      // The persona is a member of both boards, so only the address keeps it off the other one.
      const bearer = await jwt({ persona: "both" }, aud);
      expect([aud, await seen(bearer, board)]).toEqual([aud, opens]);
      expect([aud, await seen(bearer, far)]).toEqual([aud, none]);
    }
  });

  test("a token bound to one vault gets nothing from another vault's board", async () => {
    const bound = await jwt({ persona: "both", vault: "team" });
    const unbound = await jwt({ persona: "both" });
    expect(await seen(bound, board)).toEqual({ mcp: 200, a2a: 200, wake: true });
    expect(await seen(bound, far)).toEqual({ mcp: 401, a2a: 401, wake: false });
    expect(await seen(unbound, far)).toEqual({ mcp: 200, a2a: 200, wake: true });
  });

  test("the wake stream upgrades through the mount for the persona's own agent", async () => {
    expect(await wake("codex@cave", await jwt({ persona: "writer" }))).toBe("open");
  });

  test("the wake stream refuses a vault-endpoint token and another agent's stream", async () => {
    expect(await wake("codex@cave", await jwt({ persona: "writer" }, R))).not.toBe("open");
    expect(await wake("far@cave", await jwt({ persona: "writer" }))).not.toBe("open");
  });

  test("the wake stream closes when its token expires", async () => {
    const exp = Math.floor(Date.now() / 1000) + 2;
    expect(await wake("codex@cave", await jwt({ persona: "writer", exp }), 5000)).toBe(4401);
    expect(Date.now()).toBeGreaterThanOrEqual(exp * 1000);
  });

  test("a path under /boards that names nothing is 404", async () => {
    if (at === undefined) throw new Error("not started");
    for (const path of ["/boards/nothing/here", "/boards/mcp", `/boards/${board}/mcp/mcp`]) {
      // The test's own local server at an origin it chose; no request input reaches the URL.
      // nosemgrep
      expect((await fetch(new URL(path, at.origin), { method: "POST" })).status).toBe(404);
    }
  });
});
