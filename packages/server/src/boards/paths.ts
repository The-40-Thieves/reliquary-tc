// Where the hosted boards' stores and MCP endpoints are. Apart from start.ts and routes.ts, which load
// the board host's packages.
import { join } from "node:path";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";

/** The path of a board's MCP endpoint; the group is the board's id. */
export const BOARD_MCP_PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})\/mcp$/;

/** The path of a board's A2A endpoint; the group is the board's id. */
export const BOARD_A2A_PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})\/a2a$/;

/** Reads a request's body: the request with it, or the answer to a body that is not taken. */
export type ReadBody = (req: Request) => Promise<Request | Response>;

/** The `/boards/*` fetch handler. `server` is Bun's, for the wake stream's upgrade. `readBody` is
 *  asked only for a caller whose token is good. Null once the request is upgraded. */
export type BoardsFetch = (
  req: Request,
  server?: unknown,
  readBody?: ReadBody,
) => Promise<Response | null>;

/** The directory of the boards' stores: `boards.dir`, or `{cacheDir}/boards`. */
export function boardsDir(config: Pick<ServerConfig, "cacheDir" | "boards">): string {
  return config.boards?.dir ?? join(config.cacheDir, "boards");
}
