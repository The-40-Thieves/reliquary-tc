// The `/boards/*` routes (caravanserai design 0004 section 2): the board MCP endpoint, each board's
// A2A endpoint and Agent Card, its home record and its wake stream, composed from the board
// package's own handlers. Separate from `/mcp`: board tools are never vault tools.
//
// The core's MCP endpoint serves every board and its token check is not told which one a call is
// for, so this wrapper reads the boards a request names (the same rule the core applies to moved
// boards) and refuses the token unless its caller may use each of them. Read tools are not
// edge-checked, so without this a persona of another vault could read a board's ready list.
import { type A2aOptions, a2aHandler } from "@the-40-thieves/caravanserai-core/a2a";
import { type McpOptions, mcpHandler } from "@the-40-thieves/caravanserai-core/mcp";
import type { BoardAccess } from "./access";

/** The board MCP endpoint. */
export const BOARD_MCP_PATH = "/boards/mcp";

/** A fetch handler that answers its own paths and resolves to undefined for any other. */
type PartialFetch = (req: Request) => Promise<Response | undefined>;

/** The wake stream's fetch: undefined for other paths, null once the request is upgraded. */
type WakeFetch = (req: Request, server: unknown) => Promise<Response | null | undefined>;

export interface BoardRoutesOptions {
  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- both are object types under tsc; an analyzer that cannot resolve the board package reads them as any.
  host: McpOptions["host"] & A2aOptions["host"];
  access: BoardAccess;
  /** The board's home locator, `https://{host}/boards/{board}`. */
  locator: (board: string) => string;
  /** The board package's home record handler (Bun-only, so passed in). */
  home: PartialFetch;
  /** The board package's wake stream fetch (Bun-only, so passed in). */
  wake?: WakeFetch;
  onError?: (error: unknown, during: string) => void;
}

/**
 * The boards a JSON-RPC body's `tools/call` messages name: `arguments.board`, or for `send` the
 * envelope's `board`. Mirrors the board package's own reading, so both refuse the same calls.
 */
export async function namedBoards(req: Request): Promise<string[]> {
  let body: unknown;
  try {
    body = await req.clone().json();
  } catch {
    return [];
  }
  const boards: string[] = [];
  for (const m of Array.isArray(body) ? body : [body]) {
    if (m === null || typeof m !== "object" || (m as { method?: unknown }).method !== "tools/call")
      continue;
    const params = (m as { params?: { name?: unknown; arguments?: unknown } }).params;
    const args = params?.arguments as Record<string, unknown> | null | undefined;
    if (args === null || typeof args !== "object") continue;
    if (typeof args.board === "string") boards.push(args.board);
    if (params?.name === "send") {
      let envelope = args.envelope;
      if (typeof envelope === "string") {
        try {
          envelope = JSON.parse(envelope);
        } catch {
          continue;
        }
      }
      const board = (envelope as { board?: unknown } | null | undefined)?.board;
      if (typeof board === "string") boards.push(board);
    }
  }
  return boards;
}

/** The `/boards/*` fetch handler. Resolves to null once a wake request is upgraded. */
export function boardRoutes(
  o: BoardRoutesOptions,
): (req: Request, server?: unknown) => Promise<Response | null> {
  const report = (during: string) => (error: unknown) => o.onError?.(error, during);
  const a2a = a2aHandler({
    host: o.host,
    locator: o.locator,
    onError: (error, during) => o.onError?.(error, `a2a ${during}`),
    async authenticate(token, board) {
      const caller = await o.access.caller(token);
      return caller !== undefined && o.access.member(caller, board) ? caller.agent : undefined;
    },
  });
  const mcp = async (req: Request) => {
    const boards = await namedBoards(req);
    return mcpHandler({
      host: o.host,
      onError: report("mcp token check"),
      async authenticate(token) {
        const caller = await o.access.caller(token);
        if (caller === undefined) return undefined;
        return boards.every((board) => o.access.member(caller, board)) ? caller.agent : undefined;
      },
    })(req);
  };
  return async (req, server) => {
    const path = new URL(req.url).pathname;
    if (path === BOARD_MCP_PATH) return mcp(req);
    const home = await o.home(req);
    if (home !== undefined) return home;
    if (o.wake !== undefined && server !== undefined) {
      const woken = await o.wake(req, server);
      if (woken !== undefined) return woken;
    }
    return (await a2a(req)) ?? Response.json({ error: "not_found" }, { status: 404 });
  };
}
