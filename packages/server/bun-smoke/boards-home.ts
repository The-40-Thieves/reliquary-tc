// A reliquary-tc HTTP server on a real socket with a board host mounted at /boards, for the board
// suites that need Bun.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "@the-40-thieves/caravanserai-core/board";
import { FolderAcl } from "../src/acl";
import type { BoardAccess } from "../src/boards/access";
import { openBoardHost, type StartedBoards } from "../src/boards/start";
import { openDatabase } from "../src/db/open";
import { provisionCacheDb } from "../src/db/provision";
import { ToolRegistry } from "../src/mcp/registry";
import { type HttpHandle, startHttp } from "../src/transports/http";

export interface Home {
  dir: string;
  boards: StartedBoards;
  http: HttpHandle;
  origin: string;
  locator: (board: string) => string;
  close(): Promise<void>;
}

export async function home(
  name: string,
  policy: (board: string) => Policy,
  access: BoardAccess,
): Promise<Home> {
  const dir = mkdtempSync(join(tmpdir(), `reliquary-boards-${name}-`));
  const locator = (board: string) => `https://${name}/boards/${board}`;
  const boards = await openBoardHost({ dir, policy, access, locator });
  const db = await openDatabase(":memory:");
  provisionCacheDb(db);
  const http = await startHttp({
    name: "reliquary-tc",
    version: "0.0.0-test",
    registry: new ToolRegistry({ rootResolver: () => undefined }),
    auth: { mode: "none" } as never,
    db,
    vaultId: "v1",
    acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
    host: "127.0.0.1",
    port: 0,
    boards: {
      ids: [],
      scopes: () => [],
      personasAt: () => undefined,
      fetch: boards.fetch,
      websocket: boards.websocket,
    },
  });
  return {
    dir,
    boards,
    http,
    origin: `http://127.0.0.1:${http.port}`,
    locator,
    async close() {
      await http.close();
      await boards.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A board's MCP endpoint on the test's own server. */
export const mcpAt = (at: Home, board: string) => new URL(`/boards/${board}/mcp`, at.origin);
