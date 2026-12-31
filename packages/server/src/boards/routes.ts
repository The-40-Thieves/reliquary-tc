// The `/boards/*` routes (caravanserai design 0004 section 2): each board's MCP endpoint, A2A endpoint
// and Agent Card, home record and wake stream, composed from the board package's own handlers.
// Separate from `/mcp`: board tools are never vault tools.
//
// A token is checked for the board and endpoint its request is for, and its caller must be a member of
// that board: read tools are not edge-checked, so without this a persona of another vault could read a
// board's ready list. Edges belong to the agent, not to the token, so a token narrowed to reading is
// stopped here too.
import { type A2aOptions, a2aHandler } from "@the-40-thieves/caravanserai-core/a2a";
import { type McpOptions, mcpHandler } from "@the-40-thieves/caravanserai-core/mcp";
import { envelopeBoard } from "@the-40-thieves/caravanserai-core/tools";
import { type BoardAccess, type BoardCaller, memberAt } from "./access";
import { BOARD_MCP_PATH } from "./paths";
import { standingMemberAt } from "./standing";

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
  /** The address of a board's MCP endpoint, when its sign-in metadata is published: a 401 there then
   *  names that document. */
  mcpResource?: (board: string) => string;
  /** The board package's home record handler (Bun-only, so passed in). */
  home: PartialFetch;
  /** The board package's wake stream fetch (Bun-only, so passed in). */
  wake?: WakeFetch;
  onError?: (error: unknown, during: string) => void;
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
    authenticate: (token, board) => memberAt(o.access, token, board, "home"),
  });
  const mcp = (req: Request, board: string) => {
    // Of this one request. The core checks the token again after an inbox call that waited.
    let who: BoardCaller | undefined;
    // The mount has applied this server's Origin rule. The board package has a list of its own, of
    // loopback names unless it is given one, so it is given the name that was let through.
    const page = URL.parse(req.headers.get("origin") ?? "")?.hostname;
    return mcpHandler({
      host: guardWrites(o.host, (on) => who !== undefined && o.access.mayWrite(who, on)),
      board,
      allowedOriginHostnames: page ? [page] : [],
      ...(o.mcpResource ? { resource: o.mcpResource(board) } : {}),
      onError: (error, during) => o.onError?.(error, `mcp ${during}`),
      async authenticate(token, on) {
        const caller = await standingMemberAt(o.access, token, on, "mcp");
        who = caller;
        return caller;
      },
    })(req);
  };
  return async (req, server) => {
    const board = BOARD_MCP_PATH.exec(new URL(req.url).pathname)?.[1];
    if (board !== undefined) return mcp(req, board);
    const home = await o.home(req);
    if (home !== undefined) return home;
    if (o.wake !== undefined && server !== undefined) {
      const woken = await o.wake(req, server);
      if (woken !== undefined) return woken;
    }
    return (await a2a(req)) ?? Response.json({ error: "not_found" }, { status: 404 });
  };
}
