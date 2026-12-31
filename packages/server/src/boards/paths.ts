// Where the hosted boards' stores are. Apart from start.ts, which loads the board host's packages.
import { join } from "node:path";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";

/** The directory of the boards' stores: `boards.dir`, or `{cacheDir}/boards`. */
export function boardsDir(config: Pick<ServerConfig, "cacheDir" | "boards">): string {
  return config.boards?.dir ?? join(config.cacheDir, "boards");
}
