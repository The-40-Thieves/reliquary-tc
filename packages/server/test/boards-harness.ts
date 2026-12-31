// Shared by the hosted-board suites: made-up board tokens, a stand-in for the board package's host,
// and the real HTTP app with this server's own `/boards` routes in front of that host. Node-side: the
// wake stream and the home record need Bun, so bun-smoke/boards-host.test.ts has those.
import type { PersonasConfig, ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { SignJWT } from "jose";
import { FolderAcl } from "../src/acl";
import { buildBoardsVerifier } from "../src/auth/jwt-boot";
import { isPrmConfigured } from "../src/auth/protected-resource";
import type { AuthRegistry } from "../src/auth/registry";
import { allBoardResources, boardResources } from "../src/auth/resource-set";
import {
  type BoardAccess,
  boardSignIn,
  type HostedBoard,
  personaBoardAccess,
} from "../src/boards/access";
import { type BoardRoutesOptions, boardRoutes } from "../src/boards/routes";
import { provisionCacheDb } from "../src/db/provision";
import type { Database } from "../src/db/types";
import { ToolRegistry } from "../src/mcp/registry";
import { createHttpApp } from "../src/transports/http";
import { openMemoryDb } from "./helpers";

export const SECRET = "s".repeat(48);
export const R = "https://boards.test/mcp";
export const BOARD = "01J0000000000000000000000A";
export const OTHER = "01J0000000000000000000000B";
export const HOME = `https://boards.test/boards/${BOARD}`;
export const MCP = `${HOME}/mcp`;

export const hostedBoard = (id: string, vault: string): HostedBoard => ({
  id,
  vault,
  folder: "coord",
  approval: [],
  peers: [],
});

/** A token signed with the shared secret; `aud: null` leaves the audience out. */
export async function token(
  claims: Record<string, unknown>,
  aud: string | string[] | null = HOME,
  secret = SECRET,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    ...(aud === null ? {} : { aud }),
    iat: now,
    exp: now + 600,
    sub: "someone",
    ...claims,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .sign(new TextEncoder().encode(secret));
}

type Host = BoardRoutesOptions["host"];

/** A board host that answers every read with nothing, unless `over` says otherwise. */
export function fakeHost(over: Record<string, unknown> = {}): Host {
  const empty = () => Promise.resolve({ ok: {} });
  const cards = () => Promise.resolve({ ok: { cards: [], total: 0, more: false } });
  const moved = () => undefined;
  const has = () => true;
  return { ready: empty, inbox: empty, cards, moved, has, ...over } as unknown as Host;
}

/** The `/boards` routes over `host`, without the Bun-only home record and wake stream. */
export const routesOver = (
  host: Host,
  access: BoardAccess,
  more: Partial<Pick<BoardRoutesOptions, "mcpResource" | "onError" | "home" | "wake">> = {},
) =>
  boardRoutes({
    host,
    access,
    locator: (id) => `https://boards.test/boards/${id}`,
    home: () => Promise.resolve(undefined),
    ...more,
  });

/** A JSON-RPC POST with a bearer token. `wire` is the origin it is sent to. */
export const rpc = (path: string, bearer: string, body: unknown, wire = "http://localhost") =>
  new Request(`${wire}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify(body),
  });

/** One `tools/call` message. */
export const call = (name: string, args: object, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

type Fetch = (req: Request) => Response | Promise<Response | null>;

/** The statuses a token gets at the two kinds of endpoint of `board`. */
export async function atBoard(fetch: Fetch, bearer: string, board = BOARD) {
  const status = async (path: string, body: unknown) =>
    (await fetch(rpc(`/boards/${board}/${path}`, bearer, body)))?.status;
  return {
    mcp: await status("mcp", call("ready", { board })),
    a2a: await status("a2a", { jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} }),
  };
}

interface Stores {
  registry?: AuthRegistry;
  oauthDb?: Database;
  /** Told why a board refused a token. */
  refused?: Parameters<typeof personaBoardAccess>[5];
}

/** The HTTP app of a server with `auth`; `boards` is its `/boards` mount. */
export const appWith = (
  auth: ServerConfig["auth"],
  boards: Parameters<typeof createHttpApp>[0]["boards"],
  { registry, oauthDb }: Stores = {},
  personas?: PersonasConfig,
  more: Partial<Parameters<typeof createHttpApp>[0]> = {},
) => {
  const db = openMemoryDb();
  provisionCacheDb(db);
  return createHttpApp({
    name: "reliquary-tc",
    version: "t",
    registry: new ToolRegistry({ rootResolver: () => undefined }),
    auth,
    db,
    ...(oauthDb ? { oauthDb } : {}),
    ...(registry ? { authRegistry: registry } : {}),
    vaultId: "v1",
    acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
    enableDnsRebindingProtection: false,
    ...(personas ? { personas } : {}),
    ...(boards ? { boards } : {}),
    ...more,
  });
};

/** `personaBoardAccess` with the verifier a server with `auth` builds for `hosted`. */
export function accessFor(
  auth: ServerConfig["auth"],
  personas: PersonasConfig,
  hosted: readonly HostedBoard[],
  { registry, oauthDb, refused }: Stores = {},
  acl?: FolderAcl,
): BoardAccess {
  const resource = auth.resource ?? "";
  const ids = hosted.map((b) => b.id);
  const verifier = buildBoardsVerifier(auth, allBoardResources(resource, ids), registry, oauthDb);
  if (verifier === null) throw new Error("no verifier");
  return personaBoardAccess(verifier, resource, personas, hosted, () => acl, refused);
}

/** A server hosting `hosted` over the stand-in host, with `acl` for every vault. */
export function boardServer(
  auth: ServerConfig["auth"],
  personas: PersonasConfig,
  hosted: readonly HostedBoard[],
  stores: Stores = {},
  acl?: FolderAcl,
) {
  const { resource = "" } = auth;
  const fetch = routesOver(fakeHost(), accessFor(auth, personas, hosted, stores, acl), {
    ...(isPrmConfigured(auth) ? { mcpResource: (id) => boardResources(resource, id).mcp } : {}),
  });
  const boards = {
    ids: hosted.map((b) => b.id),
    ...boardSignIn(resource, personas, hosted, () => acl),
    fetch,
  };
  const { app } = appWith(auth, boards, stores, personas);
  return app;
}
