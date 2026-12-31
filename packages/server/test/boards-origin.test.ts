// Which browser pages may call a hosted board, and by which host name: the Origin and Host rules and
// the CORS answers of `/mcp`, at the board paths that take a token. bun-smoke/boards-host.test.ts has the real wake stream.
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appWith, BOARD, call, fakeHost, MCP, R, routesOver, SECRET } from "./boards-harness";

const { auth } = ServerConfigSchema.parse({
  vaults: [{ id: "v1", path: "/tmp/v1" }],
  auth: { mode: "jwt", jwtSecret: SECRET, resource: R, authorizationServers: ["https://as.test"] },
});
const LISTED = "https://listed.test";
const APP = "https://app.test:8443";

/** The token check, and the stand-in for the wake stream: both only for requests let through. */
const caller = vi.fn(() => Promise.resolve({ agent: "codex@cave", persona: "writer" }));
const wake = vi.fn((req: Request) =>
  Promise.resolve(
    new URL(req.url).pathname.includes("/partyline/")
      ? new Response(null, { status: 426 })
      : undefined,
  ),
);
beforeEach(() => {
  caller.mockClear();
  wake.mockClear();
});

const fetch = routesOver(
  fakeHost(),
  { caller, member: () => true, mayWrite: () => true },
  {
    mcpResource: () => MCP,
    wake,
    home: (req) =>
      Promise.resolve(req.url.endsWith("/home") ? Response.json({ record: 1 }) : undefined),
  },
);
const appOf = (more = {}) =>
  appWith(
    auth,
    { ids: [BOARD], scopes: () => [], personasAt: () => undefined, fetch },
    {},
    undefined,
    {
      enableDnsRebindingProtection: true,
      allowedHosts: ["boards.test"],
      allowedOrigins: [LISTED],
      corsOrigins: [APP],
      ...more,
    },
  ).app;
const app = appOf();

const at = (path: string) => `/boards/${BOARD}/${path}`;
const MCP_PATH = at("mcp");
const WAKE_PATH = at("partyline/wake/codex@cave?v=1");

/** A request as a page at `origin` sends it; `null` is a request with no Origin header. */
const ask = (
  path: string,
  origin: string | null,
  { method = "POST", bearer = "t", on = app, headers: more = {} as Record<string, string> } = {},
) => {
  const headers = new Headers({
    host: "boards.test",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    ...(origin === null ? {} : { origin }),
    ...more,
  });
  const a2a = { jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} };
  const body = JSON.stringify(path.includes("a2a") ? a2a : call("ready", { board: BOARD }));
  const init = { method, headers, ...(method === "POST" ? { body } : {}) };
  // Bun's server is Hono's env; without one there is no wake stream.
  return Promise.resolve(on.fetch(new Request(`http://boards.test${path}`, init), {}));
};

const ORIGINS: [string, string | null, boolean][] = [
  ["no Origin", null, true],
  ["its own host", "https://boards.test", true],
  ["its own host on another port", "http://boards.test:9000", true],
  ["one in allowedOrigins", LISTED, true],
  ["one in cors.allowedOrigins", APP, true],
  ["that one on another port", "https://app.test", false],
  ["a foreign one", "https://elsewhere.test", false],
  ["a name that begins like its own", "https://boards.test.elsewhere.test", false],
  ["a loopback one", "http://localhost:3000", false],
  ["an opaque one", "null", false],
];
/** What each path that takes a token answers a request that is let through. */
const PATHS = [
  ["MCP", MCP_PATH, "POST", 200],
  ["A2A", at("a2a"), "POST", 200],
  ["the wake stream", WAKE_PATH, "GET", 426],
] as const;

describe("a request to a board from a page", () => {
  describe.each(PATHS)("at %s", (_name, path, method, through) => {
    it.each(ORIGINS)("with %s", async (_origin, origin, allowed) => {
      const tokens = [{ bearer: "t" }, { bearer: "", query: "token=t" }];
      for (const { bearer, query } of tokens) {
        caller.mockClear();
        wake.mockClear();
        const url = query ? `${path}${path.includes("?") ? "&" : "?"}${query}` : path;
        const res = await ask(url, origin, { method, bearer });
        // Only the wake stream takes a token in the query.
        const accepted = query && method === "POST" ? 401 : through;
        expect([url, res.status]).toEqual([url, allowed ? accepted : 403]);
        if (!allowed) {
          expect(await res.json()).toMatchObject({ error: "origin_not_allowed" });
          expect(caller).not.toHaveBeenCalled();
          expect(wake).not.toHaveBeenCalled();
        }
      }
    });
  });

  it.each(PATHS)("is refused at %s when it is for another host", async (_name, path, method) => {
    for (const host of ["elsewhere.test", "boards.test.elsewhere.test"]) {
      const res = await ask(path, null, { method, headers: { host } });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "host_not_allowed" });
    }
    expect(caller).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });

  it.each(ORIGINS)("is let through as at /mcp, with %s", async (_name, origin, allowed) => {
    // The vault endpoint takes no board token.
    expect((await ask("/mcp", origin)).status).toBe(allowed ? 401 : 403);
  });

  it.each(["https://elsewhere.test", "chrome-extension://abc", "file://", "null"])(
    "is let through from %s without the rebinding protection, as at /mcp",
    async (origin) => {
      const on = appOf({ enableDnsRebindingProtection: false });
      expect((await ask("/mcp", origin, { on })).status).toBe(401);
      for (const [, path, method, through] of PATHS)
        expect((await ask(path, origin, { method, on })).status).toBe(through);
    },
  );

  it("is let through to the token check with a GET too", async () => {
    const res = await ask(MCP_PATH, "https://boards.test", { method: "GET", bearer: "" });
    expect(res.status).toBe(401);
  });

  it.each(["home", ".well-known/agent-card.json"])("reads %s from any page", async (path) => {
    for (const [, origin] of ORIGINS) {
      const res = await ask(at(path), origin, { method: "GET", bearer: "" });
      expect(res.status).toBe(200);
    }
  });
});

describe("CORS for a board", () => {
  const preflight = (path: string, origin: string) =>
    ask(path, origin, {
      method: "OPTIONS",
      bearer: "",
      headers: {
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });

  it("answers a preflight for the MCP endpoint", async () => {
    const res = await preflight(MCP_PATH, APP);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(APP);
    expect(res.headers.get("access-control-allow-methods")).toBe("POST");
    expect(res.headers.get("access-control-allow-headers")).toContain("Authorization");
  });

  it("lets a listed page read the challenge of the MCP endpoint", async () => {
    const res = await ask(MCP_PATH, APP, { bearer: "" });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(APP);
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it.each([
    ["another path of a board", at("a2a"), APP],
    ["the wake stream", WAKE_PATH, APP],
    ["a path that is no board", "/boards/nothing/mcp", APP],
    ["an origin that is not listed for CORS", MCP_PATH, LISTED],
  ])("gives no CORS answer for %s", async (_name, path, origin) => {
    for (const res of [await preflight(path, origin), await ask(path, origin)]) {
      expect(res.status).not.toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
