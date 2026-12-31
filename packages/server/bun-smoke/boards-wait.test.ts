// Inbox calls that wait, and wake streams that stay open, over the real board host and a real socket.
// How the token check is repeated meanwhile, without the host, is in test/boards-standing.test.ts.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { standalonePolicy } from "@the-40-thieves/caravanserai-standalone/policy";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { SignJWT } from "jose";
import { buildBoardsVerifier } from "../src/auth/jwt-boot";
import { type AuthRegistry, createAuthRegistry } from "../src/auth/registry";
import { allBoardResources, boardResources } from "../src/auth/resource-set";
import { boardEdges, personaBoardAccess } from "../src/boards/access";
import { openDatabase } from "../src/db/open";
import { provisionAuthDb } from "../src/db/provision";
import { type Home, home, mcpAt } from "./boards-home";

const SECRET = "s".repeat(48);
const R = "https://boards.test/mcp";
const board = "01J0000000000000000000000A";
const vaults = ["team"];
const scopes = ["read:notes", "write:notes"];
const config = ServerConfigSchema.parse({
  vaults: [{ id: "team", path: "/tmp/team" }],
  auth: { mode: "jwt", jwtSecret: SECRET, resource: R },
  personas: {
    writer: { vaults, scopes, agent: "writer@cave" },
    steady: { vaults, scopes, agent: "steady@cave" },
    reader: { vaults, scopes, agent: "reader@cave" },
    revoked: { vaults, scopes, agent: "revoked@cave" },
    removed: { vaults, scopes, agent: "removed@cave" },
    expired: { vaults, scopes, agent: "expired@cave" },
  },
  boards: { hosted: [{ id: board, vault: "team", folder: "coord" }] },
});

let at: Home;
let registry: AuthRegistry;

beforeAll(async () => {
  const authDb = await openDatabase(":memory:");
  provisionAuthDb(authDb);
  registry = createAuthRegistry(authDb, { configSecret: SECRET });
  const verifier = buildBoardsVerifier(config.auth, allBoardResources(R, [board]), registry);
  if (verifier === null) throw new Error("no verifier");
  const hosted = config.boards?.hosted ?? [];
  const access = personaBoardAccess(verifier, R, config.personas, hosted, () => undefined);
  const edges = hosted.flatMap((b) => boardEdges(b, config.personas, () => undefined));
  at = await home("w.test", () => standalonePolicy({ edges, peers: [] }), access);
  await at.boards.host.create(board);
});

afterAll(async () => {
  await at.close();
});

const jwt = (persona: string, claims: Record<string, unknown> = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const aud = boardResources(R, board).home;
  return new SignJWT({ aud, iat: now, exp: now + 600, sub: "someone", persona, ...claims })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .sign(new TextEncoder().encode(SECRET));
};

/** One tool call: what it answered, and how long that took. */
const call = async (bearer: string, name: string, args: object, signal?: AbortSignal) => {
  const began = performance.now();
  const res = await fetch(mcpAt(at, board), {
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
      params: { name, arguments: args },
    }),
    ...(signal ? { signal } : {}),
  });
  const { result } = (await res.json()) as { result: { structuredContent: unknown } };
  return { out: result.structuredContent, ms: performance.now() - began };
};

const inbox = (bearer: string, wait_ms: number, signal?: AbortSignal) =>
  call(bearer, "inbox", { board, wait_ms }, signal);

let sent = 0;
const message = async (recipient: string) => {
  const envelope = {
    v: 1,
    board,
    message_id: `01J000000000000000000001${String(sent++).padStart(2, "0")}`,
    recipient,
    kind: "message",
    payload: { text: "hello" },
  };
  const got = await call(await jwt("writer"), "send", { envelope });
  expect(got.out).not.toHaveProperty("error");
};

/** Resolves once `ms` have passed, for a call to reach the host and wait there. */
const settle = (ms = 300) => Bun.sleep(ms);

/** The agent's wake stream: its close code and when it closed. */
const wake = async (agent: string, bearer: string) => {
  const url = `${at.origin.replace("http", "ws")}/boards/${board}/partyline/wake/${agent}?v=1`;
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${bearer}` } } as never);
  const closed = new Promise<{ code: number; at: number }>((done) => {
    ws.addEventListener("close", (e) => done({ code: e.code, at: performance.now() }));
  });
  await new Promise((done) => ws.addEventListener("open", done));
  return { ws, closed };
};

describe("an inbox call that waits", () => {
  test("is answered when a message arrives", async () => {
    const waiting = inbox(await jwt("reader"), 20_000);
    await settle();
    await message("reader@cave");
    const { out, ms } = await waiting;
    expect(out).toMatchObject({ items: [{ envelope: { payload: { text: "hello" } } }] });
    expect(ms).toBeLessThan(5_000);
  }, 10_000);

  test("gets an ordinary empty page when nothing arrives", async () => {
    const { out, ms } = await inbox(await jwt("writer"), 500);
    expect(out).toMatchObject({ items: [], cursor: 0 });
    expect(ms).toBeGreaterThanOrEqual(480);
  }, 10_000);

  // An agent may have three such calls, and one more ends its oldest. So the oldest goes on waiting
  // only if the call whose client left has given up its place.
  test("gives up its place when its client leaves", async () => {
    const bearer = await jwt("writer");
    const over = new AbortController();
    let oldest = "waits";
    const calls = [inbox(bearer, 20_000, over.signal).finally(() => (oldest = "answered"))];
    await settle(100);
    const left = new AbortController();
    const gone = inbox(bearer, 20_000, left.signal).catch(() => "left");
    calls.push(inbox(bearer, 20_000, over.signal));
    await settle();
    left.abort();
    expect(await gone).toBe("left");
    await settle();
    calls.push(inbox(bearer, 20_000, over.signal));
    await settle();
    expect(oldest).toBe("waits");
    calls.push(inbox(bearer, 20_000, over.signal));
    await settle();
    expect(oldest).toBe("answered");
    over.abort();
    await Promise.allSettled(calls);
  }, 10_000);
});

test("a server that closes does not wait for ever for a request", async () => {
  const never = () => new Promise<undefined>(() => {});
  const access = { caller: never, member: () => true, mayWrite: () => true };
  const stuck = await home("s.test", () => standalonePolicy({ edges: [], peers: [] }), access);
  const cut = fetch(mcpAt(stuck, board), {
    method: "POST",
    headers: { authorization: "Bearer t" },
    body: "{}",
  }).catch(() => "cut");
  await settle();
  const began = performance.now();
  await stuck.boards.endRequests(300);
  const ms = performance.now() - began;
  await stuck.close();
  expect(ms).toBeGreaterThanOrEqual(280);
  expect(ms).toBeLessThan(2_000);
  expect(await cut).toBe("cut");
}, 10_000);

describe("a caller that is no longer good", () => {
  /** An inbox call and a wake stream of `persona`, both open. */
  const open = async (persona: string, claims?: Record<string, unknown>) => {
    const bearer = await jwt(persona, claims);
    const stream = await wake(`${persona}@cave`, bearer);
    return { stream, waiting: inbox(bearer, 20_000) };
  };

  test("loses its wake stream, and its inbox call gets no messages", async () => {
    const steady = await open("steady");
    const revoked = await open("revoked", { jti: "revoked-1" });
    const removed = await open("removed");
    const expired = await open("expired", { exp: Math.floor(Date.now() / 1000) + 2 });
    await settle();
    const changed = performance.now();
    registry.revoke("revoked-1", "test");
    const persona = config.personas?.removed;
    if (persona === undefined) throw new Error("no persona");
    persona.vaults = [];

    for (const { stream, waiting } of [revoked, removed, expired]) {
      const closed = await stream.closed;
      expect(closed.code).toBe(4401);
      expect(closed.at - changed).toBeLessThan(6_000);
      const { out } = await waiting;
      expect(out).toMatchObject({ error: "unauthenticated", details: { retry: "same" } });
      expect(out).not.toHaveProperty("items");
    }
    expect(performance.now() - changed).toBeLessThan(6_000);

    // The caller nothing happened to is where it was, and its call still gets what arrives.
    expect(steady.stream.ws.readyState).toBe(WebSocket.OPEN);
    await message("steady@cave");
    expect((await steady.waiting).out).toMatchObject({ items: [{ dseq: 1 }] });
    steady.stream.ws.close();
  }, 15_000);
});

describe("a wake stream asked for by a page", () => {
  /** "open", or "refused" when the server did not upgrade the request; a refused token is upgraded and
   *  then closed with 4401. */
  const ask = async (origin: string, how: "header" | "query", bearer: string) => {
    const query = how === "query" ? `&token=${bearer}` : "";
    const url = `${at.origin.replace("http", "ws")}/boards/${board}/partyline/wake/steady@cave?v=1${query}`;
    const headers = { origin, ...(how === "header" ? { authorization: `Bearer ${bearer}` } : {}) };
    const ws = new WebSocket(url, { headers } as never);
    try {
      return await new Promise<string>((done) => {
        ws.addEventListener("message", () => done("open"));
        ws.addEventListener("close", (e) => done(e.code === 4401 ? "bad token" : "refused"));
        ws.addEventListener("open", () => ws.send("ping"));
      });
    } finally {
      ws.close();
    }
  };

  test.each(["header", "query"] as const)(
    "with the token in the %s",
    async (how) => {
      const good = await jwt("steady");
      expect(await ask(at.origin, how, good)).toBe("open");
      expect(await ask(at.origin, how, "no-token")).toBe("bad token");
      for (const origin of ["https://elsewhere.test", "null"])
        for (const bearer of [good, "no-token"])
          expect([origin, await ask(origin, how, bearer)]).toEqual([origin, "refused"]);
    },
    10_000,
  );
});
