// The `/boards/*` routes (caravanserai design 0004 section 2): the board MCP endpoint, each board's
// A2A endpoint and Agent Card, its home record and its wake stream, composed from the board
// package's own handlers. Separate from `/mcp`: board tools are never vault tools.
//
// The core's MCP endpoint serves every board and its token check is not told which one a call is
// for, so this wrapper reads the boards a request names (the same rule the core applies to moved
// boards) and refuses the token unless its caller may use each of them. Read tools are not
// edge-checked, so without this a persona of another vault could read a board's ready list. Edges
// belong to the agent, not to the token, so a token narrowed to reading is stopped here too.
import { type A2aOptions, a2aHandler } from "@the-40-thieves/caravanserai-core/a2a";
import { type McpOptions, mcpHandler } from "@the-40-thieves/caravanserai-core/mcp";
import { envelopeBoard } from "@the-40-thieves/caravanserai-core/tools";
import type { BoardAccess, BoardCaller } from "./access";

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

/**
 * `host` for one request's caller: a send on a board where `mayWrite` is false gets the board's own
 * refusal for a missing edge. Every tool that writes goes through `send`, whatever the call's shape.
 * `whoami` lists the agent's edges, so there it lists none: it must agree with what `send` decides,
 * and `complete` is true because that is all of them.
 */
function guardWrites(
  host: McpOptions["host"],
  mayWrite: (board: string) => boolean,
): McpOptions["host"] {
  return {
    async send(agent, envelope) {
      const board = envelopeBoard(envelope);
      // An envelope that names no board is the host's to refuse.
      if (typeof board !== "string" || mayWrite(board)) return host.send(agent, envelope);
      return { error: "no_edge", message: "this token may only read the board", status: 403 };
    },
    inbox: (board, agent, limit, wait) => host.inbox(board, agent, limit, wait),
    ack: (board, agent, epoch, through) => host.ack(board, agent, epoch, through),
    ready: (board, agent, limit) => host.ready(board, agent, limit),
    getCard: (board, agent, card) => host.getCard(board, agent, card),
    listCards: (board, agent, query) => host.listCards(board, agent, query),
    async whoami(board, agent) {
      const res = await host.whoami(board, agent);
      // A refusal has no `ok`, and nothing to change.
      if (mayWrite(board) || typeof res.ok !== "object" || res.ok === null) return res;
      return { ...res, ok: { ...res.ok, edges: [], complete: true } };
    },
    moved: (board) => host.moved?.(board),
    ...(host.anyMoved ? { anyMoved: () => host.anyMoved?.() ?? true } : {}),
    ...(host.telemetry ? { telemetry: host.telemetry } : {}),
  };
}

/** The `/boards/*` fetch handler. Resolves to null once a wake request is upgraded. */
export function boardRoutes(
  o: BoardRoutesOptions,
): (req: Request, server?: unknown) => Promise<Response | null> {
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
    let who: BoardCaller | undefined;
    return mcpHandler({
      host: guardWrites(o.host, (board) => who !== undefined && o.access.mayWrite(who, board)),
      onError: (error, during) => o.onError?.(error, `mcp ${during}`),
      async authenticate(token) {
        const caller = await o.access.caller(token);
        if (caller === undefined) return undefined;
        who = caller;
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
