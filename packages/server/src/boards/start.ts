// Starting the board host (caravanserai design 0004, sections 1 to 6). The board package's host,
// wake stream and home record need Bun (bun:sqlite, Bun's WebSocket upgrade), so ./board-package.js
// is loaded only when `boards` is configured: a Node server never loads it, and refuses a `boards`
// config instead.
import { join } from "node:path";
import type { Tracer } from "@opentelemetry/api";
import type { Policy } from "@the-40-thieves/caravanserai-core/board";
import { SENT_KINDS, standalonePolicy } from "@the-40-thieves/caravanserai-standalone/policy";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { FolderAcl } from "../acl";
import { boardApprovalGate } from "../auth/board-approvals";
import { type BoardKeyStore, boardKeyStore, hostKeyStore } from "../auth/board-keys";
import { existsNoFollow } from "../auth/key-files";
import { isPrmConfigured } from "../auth/protected-resource";
import { authKeysDir, BOARD_KEY_FILE_PREFIX } from "../auth/registry-markers";
import { boardResources } from "../auth/resource-set";
import type { TokenVerifier } from "../auth/verifier";
import type { Database } from "../db/types";
import type { AuthRejectionDetail } from "../transports/http-auth";
import { type BoardAccess, boardEdges, type HostedBoard, personaBoardAccess } from "./access";
import type { Host } from "./board-package.js";
import { type BoardsFetch, boardsDir } from "./paths";
import { boardRoutes } from "./routes";
import { standingMemberAt } from "./standing";

/** True under the Bun runtime, the only one the board host runs on. */
export const onBun = (): boolean => typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/** A started board host and the `/boards/*` handlers in front of it. */
export interface StartedBoards {
  fetch: BoardsFetch;
  /** Bun.serve's `websocket` option, for the wake stream. */
  websocket: unknown;
  /** Answer every inbox call that waits, hold none from here on, and wait until no board request
   *  runs, for `ms` at most. Before the HTTP server closes, which cuts what still runs. */
  endRequests(ms: number): Promise<void>;
  host: Host;
  close(): Promise<void>;
}

export interface OpenBoardHostOptions {
  dir: string;
  policy: (board: string) => Policy;
  access: BoardAccess;
  locator: (board: string) => string;
  /** See `BoardRoutesOptions.mcpResource`. */
  mcpResource?: (board: string) => string;
  keys?: BoardKeyStore;
  /** Traces board tool calls and writes. Unset: the board package looks for a global one. */
  tracer?: Tracer | undefined;
  onError?: (error: unknown, during: string) => void;
}

/** Start a board host over `dir` with its routes. Bun only. */
export async function openBoardHost(o: OpenBoardHostOptions): Promise<StartedBoards> {
  if (!onBun()) throw new Error("coordination boards need the Bun runtime");
  // This exact specifier: the npm build leaves it alone and builds the module beside dist/cli.js.
  const { BoardHost, PartialKey, wakeHandler, homeHandler, readBoardWasm } = await import(
    "./board-package.js"
  );
  const report = (during: string) => (error: unknown) => o.onError?.(error, during);
  const host = await BoardHost.start({
    dir: o.dir,
    wasm: readBoardWasm(),
    policy: o.policy,
    ...(o.keys ? { keys: hostKeyStore(o.keys, PartialKey) } : {}),
    locator: o.locator,
    onError: (error, context) => o.onError?.(error, `board ${context.board}: ${context.during}`),
    warn: (message, context) => o.onError?.(new Error(message), `board ${context.board}`),
    ...(o.tracer ? { tracer: o.tracer } : {}),
  });
  const wake = wakeHandler({
    host,
    onError: (error, during) => report(`wake ${during}`)(error),
    authenticate: (token, board) => standingMemberAt(o.access, token, board, "home"),
  });
  const routes = boardRoutes({
    host,
    access: o.access,
    locator: o.locator,
    ...(o.mcpResource ? { mcpResource: o.mcpResource } : {}),
    home: homeHandler(host, {
      onError: (error, board) => o.onError?.(error, `home ${board}`),
    }),
    wake: wake.fetch,
    ...(o.onError ? { onError: o.onError } : {}),
  });
  /** The requests that run. An upgraded wake stream is none: its request ends with the upgrade. */
  const running = new Set<Promise<unknown>>();
  return {
    fetch(...args) {
      const answer = routes(...args);
      running.add(answer);
      const over = () => running.delete(answer);
      answer.then(over, over);
      return answer;
    },
    websocket: wake.websocket,
    async endRequests(ms) {
      host.endHolds();
      let late = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((done) => {
        timer = setTimeout(() => {
          late = true;
          done();
        }, ms);
      });
      while (running.size > 0 && !late) await Promise.race([Promise.allSettled(running), limit]);
      clearTimeout(timer);
      // The last answer still has to go through the HTTP app to its socket.
      await new Promise((done) => setImmediate(done));
    },
    host,
    close: () => host.close(),
  };
}

export interface StartBoardsOptions {
  config: ServerConfig;
  /** `buildBoardsVerifier`'s, for the addresses of `config.boards`. */
  verifier: TokenVerifier;
  /** auth.db, where held writes and their decisions live. */
  authDb: Database;
  aclFor: (vault: string) => FolderAcl | undefined;
  tracer?: Tracer | undefined;
  onError?: (error: unknown, during: string) => void;
  /** Told why a token was refused at a board. */
  onRefused?: ((detail: AuthRejectionDetail) => void) | undefined;
}

/**
 * Refuse an `approval` entry that is no kind an agent sends: it would hold nothing. The kinds are
 * the board package's, which the shared config schema does not import.
 */
function checkApprovalKinds(hosted: readonly HostedBoard[]): void {
  const known = new Set<string>(SENT_KINDS);
  for (const { id, approval } of hosted) {
    const unknown = approval.filter((kind) => !known.has(kind));
    if (unknown.length === 0) continue;
    const named = unknown.map((kind) => JSON.stringify(kind)).join(", ");
    throw new Error(
      `board ${id}: approval names ${named}, which no agent sends; the kinds it may hold are ${SENT_KINDS.join(", ")}`,
    );
  }
}

/**
 * Start the boards `config.boards` hosts: personas and folder ACLs decide edges, holds wait in
 * auth.db for a human, seeds stay in the registry's key directory. A configured board this host
 * does not have yet is created with its configured id, unless an import of it was prepared here and
 * has not finished, or its key is here without its database: a new board under its id would have
 * another key. Such a board is reported, and the others start.
 */
export async function startBoards(o: StartBoardsOptions): Promise<StartedBoards> {
  const boards = o.config.boards;
  const resource = o.config.auth.resource;
  if (boards === undefined) throw new Error("no boards configured");
  if (!onBun()) {
    throw new Error(
      "boards need the Bun runtime (the board host uses bun:sqlite and Bun's WebSocket upgrade): run reliquary-tc under Bun, or remove the boards section",
    );
  }
  if (resource === undefined) {
    throw new Error("boards need auth.resource, so board tokens can be bound to a board's address");
  }
  checkApprovalKinds(boards.hosted);
  const hosted = new Map(boards.hosted.map((b) => [b.id, b]));
  const gate = boardApprovalGate(o.authDb, {
    holdKinds: (board) => hosted.get(board)?.approval ?? [],
  });
  const policy = (board: string): Policy => {
    const spec = hosted.get(board);
    const edges = spec ? boardEdges(spec, o.config.personas, o.aclFor) : [];
    // Edges, peers and admission limits from the standalone policy; the approval gate from auth.db,
    // where a human decides held writes (the standalone gate can only deny listed kinds outright).
    return { ...standalonePolicy({ edges, peers: spec?.peers ?? [] }), approve: gate };
  };
  const dir = boardsDir(o.config);
  const keysDir = authKeysDir(o.config.cacheDir);
  const keyFile = (id: string) => join(keysDir, `${BOARD_KEY_FILE_PREFIX}${id}.key`);
  /** The files of an import of `id` that is not finished; none when there is no such import. The
   *  board package keeps `.import` from prepareImport() until the import commits, and `.importing`
   *  after a crash that left the board's whole key, until that key is taken by an import or gone. */
  const unfinished = (id: string): string[] => {
    const secret = join(dir, `${id}.import`);
    const begun = existsNoFollow(join(dir, `${id}.importing`));
    if (!begun && !existsNoFollow(secret)) return [];
    return [secret, keyFile(id)].filter(existsNoFollow);
  };
  /** Why `id`, which this host does not have, is not created. Undefined when it can be. */
  const hindrance = (id: string): string | undefined => {
    const files = unfinished(id);
    if (files.length > 0)
      return `the import of this board is not finished, so it is not served: repeat the import, or delete ${files.join(" and ")} to have a new board created at the next start`;
    const key = keyFile(id);
    if (!existsNoFollow(key)) return undefined;
    return `its key ${key} is here but its database ${join(dir, `${id}.sqlite`)} is not, so it is not served: restore the database, or delete the key to have a new board created at the next start`;
  };
  const started = await openBoardHost({
    dir,
    policy,
    access: personaBoardAccess(
      o.verifier,
      resource,
      o.config.personas,
      boards.hosted,
      o.aclFor,
      o.onRefused,
    ),
    locator: (board) => boardResources(resource, board).home,
    ...(isPrmConfigured(o.config.auth)
      ? { mcpResource: (board: string) => boardResources(resource, board).mcp }
      : {}),
    keys: boardKeyStore(keysDir),
    tracer: o.tracer,
    ...(o.onError ? { onError: o.onError } : {}),
  });
  try {
    for (const { id } of boards.hosted) {
      if (started.host.has(id)) continue;
      const problem = hindrance(id);
      if (problem === undefined) await started.host.create(id);
      else o.onError?.(new Error(problem), `board ${id}`);
    }
  } catch (e) {
    await started.close();
    throw e;
  }
  return started;
}
