// Which token opens which endpoint of a hosted coordination board, over the real HTTP app: tokens the
// bundled authorization server issued and hand-minted ones; and what a check that cannot decide
// answers (503) beside a token that is bad (401).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type AuthRegistry,
  createAuthRegistry,
  createLostAuthRegistry,
} from "../src/auth/registry";
import { boardResources } from "../src/auth/resource-set";
import { provisionAuthDb } from "../src/db/provision";
import { MetricsRecorder } from "../src/metrics/registry";
import { reportAuthRejection } from "../src/transports/http";
import type { AuthRejectionDetail } from "../src/transports/http-auth";
import { cleanupFlows, issue, makeFlow, mcpPing, RESOURCE } from "./as-flow-harness";
import {
  accessFor,
  atBoard,
  BOARD,
  boardServer,
  call,
  fakeHost,
  hostedBoard,
  MCP,
  OTHER,
  R,
  routesOver,
  rpc,
  SECRET,
  token,
} from "./boards-harness";
import { openMemoryDb } from "./helpers";

const scopes = ["read:notes", "write:notes"];
const personas = { member: { vaults: ["v1"], scopes, agent: "codex@cave" } };
// The persona is a member of both boards, so only the token's audience tells them apart.
const hosted = [hostedBoard(BOARD, "v1"), hostedBoard(OTHER, "v1")];

const yes = { mcp: 200, a2a: 200 };
const no = { mcp: 401, a2a: 401 };
/** What each address of board A opens at board A. */
const OPENS = [
  ["MCP address", "mcp", { mcp: 200, a2a: 401 }],
  ["home locator", "home", yes],
] as const;

const parse = (auth: Record<string, unknown>) =>
  ServerConfigSchema.parse({
    vaults: [{ id: "v1", path: "/tmp/v1" }],
    auth: { mode: "jwt", ...auth },
  }).auth;

const jtiOf = (jwt: string) => JSON.parse(atob(jwt.split(".")[1] ?? "")).jti as string;

describe("a token the authorization server issued", () => {
  afterEach(cleanupFlows);

  const setUp = async () => {
    const flow = await makeFlow({ boards: [BOARD, OTHER], personas });
    const metrics = new MetricsRecorder();
    const refused = (d: AuthRejectionDetail) => reportAuthRejection(d, { metrics });
    const stores = { registry: flow.registry, oauthDb: flow.db, refused };
    const app = boardServer(flow.auth, personas, hosted, stores);
    const access = async (resource: string) =>
      (await issue(flow, { resource, scope: scopes.join(" ") }, { persona: "member" })).access;
    return { app, flow, access, metrics };
  };

  it.each(OPENS)("for a board's %s opens that board, and nothing else", async (_n, which, at) => {
    const { app, flow, access } = await setUp();
    const bearer = await access(boardResources(RESOURCE, BOARD)[which]);
    expect(await atBoard(app.fetch, bearer)).toEqual(at);
    expect(await atBoard(app.fetch, bearer, OTHER)).toEqual(no);
    expect(await mcpPing({ ...flow, app }, bearer)).toBe(401);
  });

  it("for the vault endpoint opens no board", async () => {
    const { app, flow, access } = await setUp();
    const bearer = await access(RESOURCE);
    for (const { id } of hosted) expect(await atBoard(app.fetch, bearer, id)).toEqual(no);
    expect(await mcpPing({ ...flow, app }, bearer)).toBe(200);
  });

  it("opens no board once it is revoked, which is counted and logged as at /mcp", async () => {
    const { app, flow, access, metrics } = await setUp();
    const bearer = await access(boardResources(RESOURCE, BOARD).home);
    expect(await atBoard(app.fetch, bearer)).toEqual(yes);
    flow.registry.revoke(jtiOf(bearer), "test");
    const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(await atBoard(app.fetch, bearer)).toEqual(no);
    const lines = written.mock.calls.map(([line]) => String(line));
    written.mockRestore();
    // One of each for the two endpoints asked.
    expect(lines).toEqual(
      Array(2).fill(expect.stringMatching(/^auth: rejected reason=token_revoked/)),
    );
    expect(await metrics.metrics()).toContain(
      'reliquary_tc_auth_rejections_total{reason="token_revoked"} 2',
    );
  });

  it.each(["mcp", "a2a"])(
    "is refused at %s, once, when it is revoked before the body is there",
    async (endpoint) => {
      const { app, flow, access, metrics } = await setUp();
      const bearer = await access(boardResources(RESOURCE, BOARD).home);
      const { headers } = rpc("/", bearer, {});
      const body = new ReadableStream(
        {
          pull(to) {
            flow.registry.revoke(jtiOf(bearer), "test");
            to.enqueue(new TextEncoder().encode(JSON.stringify(call("ready", { board: BOARD }))));
            to.close();
          },
        },
        { highWaterMark: 0 },
      );
      const init = { method: "POST", headers, body, duplex: "half" } as RequestInit;
      const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const res = await app.request(`http://localhost/boards/${BOARD}/${endpoint}`, init);
      const lines = written.mock.calls.map(([line]) => String(line));
      written.mockRestore();
      expect(res.status).toBe(401);
      expect(lines).toEqual([expect.stringMatching(/^auth: rejected reason=token_revoked/)]);
      expect(await metrics.metrics()).toContain(
        'reliquary_tc_auth_rejections_total{reason="token_revoked"} 1',
      );
    },
  );
});

describe.each([R, "https://boards.test"])("a hand-minted token, auth.resource %s", (resource) => {
  const bare = { jwtSecret: SECRET, resource };
  // With an authorization server named, `/mcp` binds the audience to auth.resource; without, a shared
  // secret binds none there.
  const bound = parse({ ...bare, authorizationServers: ["https://as.test"] });
  const unbound = parse(bare);
  const vault = async (auth: typeof bound, bearer: string) =>
    (
      await boardServer(auth, personas, hosted).fetch(
        rpc("/mcp", bearer, { jsonrpc: "2.0", id: 1, method: "ping" }),
      )
    ).status;
  const mint = (aud: string | string[] | null) => token({ persona: "member" }, aud);

  it.each(OPENS)("for a board's %s opens that board, and nothing else", async (_n, which, at) => {
    const bearer = await mint(boardResources(resource, BOARD)[which]);
    for (const auth of [bound, unbound]) {
      const app = boardServer(auth, personas, hosted);
      expect(await atBoard(app.fetch, bearer)).toEqual(at);
      expect(await atBoard(app.fetch, bearer, OTHER)).toEqual(no);
      expect(await vault(auth, bearer)).toBe(401);
    }
  });

  it.each([
    ["auth.resource", resource, 200],
    ["{auth.resource}/boards", `${resource}/boards`, 401],
    ["another server", "https://elsewhere.test/mcp", 401],
    ["no audience", null, 401],
  ])("for %s opens no board", async (_n, aud, atVault) => {
    const bearer = await mint(aud);
    for (const auth of [bound, unbound]) {
      const app = boardServer(auth, personas, hosted);
      for (const { id } of hosted) expect(await atBoard(app.fetch, bearer, id)).toEqual(no);
    }
    expect(await vault(bound, bearer)).toBe(atVault);
  });

  it("without an audience still opens a vault endpoint that binds none", async () => {
    expect(await vault(unbound, await mint(null))).toBe(200);
  });

  it("for two addresses opens what each of them opens", async () => {
    const [a, b] = [boardResources(resource, BOARD), boardResources(resource, OTHER)];
    const bearer = await mint([a.home, b.mcp]);
    const app = boardServer(bound, personas, hosted);
    expect(await atBoard(app.fetch, bearer)).toEqual(yes);
    expect(await atBoard(app.fetch, bearer, OTHER)).toEqual({ mcp: 200, a2a: 401 });
  });

  it("is pointed to the metadata of the board's MCP endpoint, where there is any", async () => {
    const path = `/boards/${BOARD}/mcp`;
    const challenge = async (auth: typeof bound) => {
      const res = await boardServer(auth, personas, hosted).request(path, { method: "POST" });
      expect(res.status).toBe(401);
      return res.headers.get("www-authenticate");
    };
    expect(await challenge(bound)).toContain(
      `resource_metadata="https://boards.test/.well-known/oauth-protected-resource${path}"`,
    );
    expect(await challenge(unbound)).not.toContain("resource_metadata");
  });
});

it("a path that is no endpoint of a board is 404", async () => {
  const app = boardServer(parse({ jwtSecret: SECRET, resource: R }), personas, hosted);
  const bearer = await token({ persona: "member" });
  const paths = [
    "/boards/mcp",
    `/boards/${BOARD.toLowerCase()}/mcp`,
    `/boards/${BOARD}/mcp/`,
    `/boards/${BOARD}/mcp/mcp`,
    `/x/boards/${BOARD}/mcp`,
  ];
  for (const path of paths) {
    const res = await app.fetch(rpc(path, bearer, call("ready", { board: BOARD })));
    expect(res.status, path).toBe(404);
  }
});

describe("a check that cannot decide", () => {
  /** Statuses at the board, and what was reported. */
  const over = async (auth: ReturnType<typeof parse>, bearer: string, registry?: AuthRegistry) => {
    const reports: string[] = [];
    const access = accessFor(auth, personas, hosted, registry ? { registry } : {});
    const onError = (_e: unknown, during: string) => reports.push(during);
    return { ...(await atBoard(routesOver(fakeHost(), access, { onError }), bearer)), reports };
  };
  const failed = { mcp: 503, a2a: 503, reports: ["mcp token check", "a2a token check"] };
  const refused = { ...no, reports: [] };

  describe("because of the key server", () => {
    let privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
    let keys: object[];
    let server: Server | undefined;
    beforeAll(async () => {
      const pair = await generateKeyPair("ES256");
      privateKey = pair.privateKey;
      keys = [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256" }];
    });
    afterEach(() => {
      server?.close();
      server?.closeAllConnections();
      server = undefined;
    });

    const signed = (key = privateKey, expires = "5m") =>
      new SignJWT({ persona: "member", sub: "someone", aud: MCP })
        .setProtectedHeader({ alg: "ES256", kid: "k1" })
        .setExpirationTime(expires)
        .sign(key);
    /** Serves `answer` as the key set of the config this returns. */
    const keysAt = async (status: number, body: string) => {
      const s = createServer((_req, res) => res.writeHead(status).end(body));
      server = s;
      await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
      const { port } = s.address() as AddressInfo;
      return parse({ jwksUri: `http://127.0.0.1:${port}/jwks`, resource: R });
    };

    it.each([
      ["answers 500", 500, "down"],
      ["answers no key set", 200, "{}"],
      ["answers a key set that is none", 200, '{"keys":["nope"]}'],
    ])("is 503 when it %s", async (_n, status, body) => {
      expect(await over(await keysAt(status, body), await signed())).toEqual(failed);
    });

    it("is 503 when it cannot be reached", async () => {
      const auth = await keysAt(200, "");
      await new Promise((done) => server?.close(done));
      expect(await over(auth, await signed())).toEqual(failed);
    });

    it("is 401 for a bad token when the keys are there", async () => {
      const auth = await keysAt(200, JSON.stringify({ keys }));
      expect(await over(auth, await signed())).toEqual({ mcp: 200, a2a: 401, reports: [] });
      const { privateKey: stranger } = await generateKeyPair("ES256");
      for (const bad of [await signed(stranger), await signed(privateKey, "-5m")])
        expect(await over(auth, bad)).toEqual(refused);
    });
  });

  const shared = parse({ jwtSecret: SECRET, resource: R });
  /** The registry of a server where no key was ever rotated in, as every server in jwt mode has. */
  const emptyRegistry = (configSecret?: string) => {
    const db = openMemoryDb();
    provisionAuthDb(db);
    return createAuthRegistry(db, { configSecret });
  };

  it("is 503 when the registry is lost", async () => {
    const lost = createLostAuthRegistry("/tmp/keys", "lost");
    expect(await over(shared, await token({ persona: "member" }), lost)).toEqual(failed);
  });

  it("is 503 when the registry fails for a reason nobody expected", async () => {
    const broken = {
      health: () => ({ state: "ok" }),
      verificationKey: () => new TextEncoder().encode(SECRET),
      isRevoked: () => {
        throw new Error("disk I/O error");
      },
    } as unknown as AuthRegistry;
    const bearer = await token({ persona: "member", jti: "t1" });
    expect(await over(shared, bearer, broken)).toEqual(failed);
  });

  it("is not what a bad token meets", async () => {
    const good = await token({ persona: "member" });
    const [head, body, signature] = good.split(".");
    const header = (h: object) => btoa(JSON.stringify(h)).replaceAll("=", "");
    const alg = (name: string) => header({ alg: name });
    const bad = [
      "no-jwt",
      "a.b.c",
      `${head}.${body}`,
      `${head}.!!.${signature}`,
      `${head}.${body}.${"A".repeat(43)}`,
      `${alg("none")}.${body}.`,
      `${alg("RS256")}.${body}.${signature}`,
      `${alg("HS512")}.${body}.${signature}`,
      ...[["a", "b"], [["a"]], {}, 7, null].flatMap((kid) =>
        ["HS256", "ES256"].map((name) => `${header({ alg: name, kid })}.${body}.${signature}`),
      ),
      await token({ persona: "member" }, MCP, "t".repeat(48)),
      await token({ persona: "member", exp: 1 }),
      await token({ persona: "member", exp: "soon" }),
      await token({ persona: "member", jti: 7 }),
      await token({ persona: "ghost" }),
    ];
    for (const bearer of bad) {
      expect(await over(shared, bearer), bearer).toEqual(refused);
      expect(await over(shared, bearer, emptyRegistry(SECRET)), bearer).toEqual(refused);
    }
  });

  it("is not what a token of a key this server does not use meets", async () => {
    // Signed with a shared secret, at a server that has none.
    const old = await token({ persona: "member" });
    const jwksOnly = parse({ jwks: { keys: [] }, resource: R });
    expect(await over(jwksOnly, old, emptyRegistry())).toEqual(refused);
    const flow = await makeFlow({ boards: [BOARD], personas });
    try {
      expect(await over(flow.auth, old, flow.registry)).toEqual(refused);
      // Issued by the authorization server, which has been switched off since.
      const home = boardResources(RESOURCE, BOARD).home;
      const { access } = await issue(
        flow,
        { resource: home, scope: scopes.join(" ") },
        { persona: "member" },
      );
      expect(await over(flow.auth, access, flow.registry)).toEqual({ ...yes, reports: [] });
      const off = parse({ jwks: { keys: [] }, resource: RESOURCE });
      expect(await over(off, access, flow.registry)).toEqual(refused);
    } finally {
      cleanupFlows();
    }
  });
});

it("an inbox call stops waiting, and gets no messages, when its token expires", async () => {
  let ended = 0;
  const host = fakeHost({
    // Holds the call as the board does: until its signal says that the caller is gone.
    inbox: async (
      _b: string,
      _a: string,
      _l: unknown,
      wait: { signal: AbortSignal; check(): Promise<object | undefined> },
    ) => {
      await new Promise((done) => wait.signal.addEventListener("abort", done, { once: true }));
      ended = Date.now();
      return (await wait.check()) ?? { ok: { items: ["kept back"] } };
    },
  });
  const auth = parse({ jwtSecret: SECRET, resource: R });
  const exp = Math.floor(Date.now() / 1000) + 2;
  const bearer = await token({ persona: "member", exp }, MCP);
  const inbox = call("inbox", { board: BOARD, wait_ms: 20_000 });
  const res = await routesOver(
    host,
    accessFor(auth, personas, hosted),
  )(rpc(`/boards/${BOARD}/mcp`, bearer, inbox));
  const text = await res?.text();
  expect(text).toContain("unauthenticated");
  expect(text).not.toContain("kept back");
  expect(ended).toBeGreaterThanOrEqual(exp * 1000);
});
