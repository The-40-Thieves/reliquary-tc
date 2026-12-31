// Where the hosted boards' stores and MCP endpoints are. Apart from start.ts and routes.ts, which load
// the board host's packages.
import { join } from "node:path";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";

/** The path of a board's MCP endpoint; the group is the board's id. */
export const BOARD_MCP_PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})\/mcp$/;

/** The directory of the boards' stores: `boards.dir`, or `{cacheDir}/boards`. */
export function boardsDir(config: Pick<ServerConfig, "cacheDir" | "boards">): string {
  return config.boards?.dir ?? join(config.cacheDir, "boards");
}
