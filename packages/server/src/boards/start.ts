// Starting the board host (caravanserai design 0004, sections 1 to 6). The board package's host,
// wake stream and home record need Bun (bun:sqlite, Bun's WebSocket upgrade), and their type
// declarations pull Bun's globals into whatever program imports them. So they are loaded here by a
// specifier the compiler does not follow, behind the small local interfaces below, and only when
// `boards` is configured: a Node server never loads them, and refuses a `boards` config instead.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Policy } from "@the-40-thieves/caravanserai-core/board";
import { standalonePolicy } from "@the-40-thieves/caravanserai-standalone/policy";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { FolderAcl } from "../acl";
import { boardApprovalGate } from "../auth/board-approvals";
import { type BoardKeyStore, boardKeyStore, hostKeyStore } from "../auth/board-keys";
import { authKeysDir, BOARD_KEY_FILE_PREFIX } from "../auth/registry-markers";
import { boardsResource } from "../auth/resource-set";
import type { TokenVerifier } from "../auth/verifier";
import type { Database } from "../db/types";
import { type BoardAccess, boardEdges, personaBoardAccess } from "./access";
import { type BoardRoutesOptions, boardRoutes } from "./routes";

type RouteHost = BoardRoutesOptions["host"];

/** The parts of the board package's BoardHost this server uses. */
interface Host extends RouteHost {
  has(board: string): boolean;
  create(id?: string): Promise<{ board: string; key: string }>;
  /** Every wake event of every board; returns the unsubscribe. */
  subscribe(listener: (event: { board: string; recipient: string }) => void): () => void;
  /** Moving a board between homes (design 0004 section 6), as the board package does it. */
  move(
    board: string,
    locator: string,
    to?: string,
  ): Promise<{ export: string; record: string; sealedSeed?: string }>;
  prepareImport(board: string): Promise<string>;
  import(
    board: string,
    exportText: string,
    locator: string,
    sealedSeed?: string,
  ): Promise<{ board: string; key: string; record: string }>;
  releaseKey(board: string): Promise<void>;
  close(): Promise<void>;
}

interface HostModule {
  BoardHost: {
    start(options: {
      dir: string;
      wasm: Uint8Array;
      policy: (board: string) => Policy;
      keys?: BoardKeyStore;
      locator: (board: string) => string;
      onError?: (error: unknown, context: { board: string; during: string }) => void;
      warn?: (message: string, context: { board: string }) => void;
    }): Promise<Host>;
  };
  /** What a key store's `load` throws for a key a crash left half written. */
  PartialKey: new (
    message: string,
    options?: ErrorOptions,
  ) => Error;
}
interface WakeModule {
  wakeHandler: (options: {
    host: Host;
    /** The caller, whose stream closes at `expiresAt`, or undefined to refuse the token. */
    authenticate: (
      token: string,
      board: string,
    ) => Promise<{ agent: string; expiresAt?: number } | undefined>;
    onError?: (error: unknown, during: string) => void;
  }) => {
    fetch: (req: Request, server: unknown) => Promise<Response | null | undefined>;
    websocket: unknown;
  };
}
interface HomeModule {
  homeHandler: (host: Host) => (req: Request) => Promise<Response | undefined>;
}
interface WasmModule {
  wasmUrl: URL;
}

const CORE = "@the-40-thieves/caravanserai-core";
/** Load a Bun-only module of the board package. The specifier is a value, not a literal, so the
 *  compiler never reads its declarations (see the header). */
const load = <T>(subpath: string): Promise<T> =>
  // eslint-disable-next-line no-unsanitized/method -- CORE and a fixed subpath from this module, never input; non-literal so tsc skips the Bun-only declarations.
  import(`${CORE}/${subpath}`) as Promise<T>;

/** True under the Bun runtime, the only one the board host runs on. */
export const onBun = (): boolean => typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/** A started board host and the `/boards/*` handlers in front of it. */
export interface StartedBoards {
  /** The `/boards/*` fetch handler; `server` is Bun's, for the wake stream's upgrade. Null once upgraded. */
  fetch: (req: Request, server?: unknown) => Promise<Response | null>;
  /** Bun.serve's `websocket` option, for the wake stream. */
  websocket: unknown;
  host: Host;
  close(): Promise<void>;
}

export interface OpenBoardHostOptions {
  dir: string;
  policy: (board: string) => Policy;
  access: BoardAccess;
  locator: (board: string) => string;
  keys?: BoardKeyStore;
  onError?: (error: unknown, during: string) => void;
}

/** Start a board host over `dir` with its routes. Bun only. */
export async function openBoardHost(o: OpenBoardHostOptions): Promise<StartedBoards> {
  if (!onBun()) throw new Error("coordination boards need the Bun runtime");
  const [{ BoardHost, PartialKey }, { wakeHandler }, { homeHandler }, { wasmUrl }] =
    await Promise.all([
      load<HostModule>("host"),
      load<WakeModule>("wake"),
      load<HomeModule>("home"),
      load<WasmModule>("wasm"),
    ]);
  const report = (during: string) => (error: unknown) => o.onError?.(error, during);
  const host = await BoardHost.start({
    dir: o.dir,
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the board package's own release build, next to its module.
    wasm: readFileSync(wasmUrl),
    policy: o.policy,
    ...(o.keys ? { keys: hostKeyStore(o.keys, PartialKey) } : {}),
    locator: o.locator,
    onError: (error, context) => o.onError?.(error, `board ${context.board}: ${context.during}`),
    warn: (message, context) => o.onError?.(new Error(message), `board ${context.board}`),
  });
  const wake = wakeHandler({
    host,
    onError: (error, during) => report(`wake ${during}`)(error),
    async authenticate(token, board) {
      const caller = await o.access.caller(token);
      if (caller === undefined || !o.access.member(caller, board)) return undefined;
      const { agent, expiresAt } = caller;
      return { agent, ...(expiresAt !== undefined ? { expiresAt } : {}) };
    },
  });
  return {
    fetch: boardRoutes({
      host,
      access: o.access,
      locator: o.locator,
      home: homeHandler(host),
      wake: wake.fetch,
      ...(o.onError ? { onError: o.onError } : {}),
    }),
    websocket: wake.websocket,
    host,
    close: () => host.close(),
  };
}

export interface StartBoardsOptions {
  config: ServerConfig;
  /** A verifier bound to the boards resource (`buildJwtVerifier` with audience and resource R/boards). */
  verifier: TokenVerifier;
  /** auth.db, where held writes and their decisions live. */
  authDb: Database;
  aclFor: (vault: string) => FolderAcl | undefined;
  onError?: (error: unknown, during: string) => void;
}

/**
 * Start the boards `config.boards` hosts: personas and folder ACLs decide edges, holds wait in
 * auth.db for a human, seeds stay in the registry's key directory. A configured board this host
 * does not have yet is created with its configured id, unless an import of it was prepared here and
 * has not finished: a new board under its id would have another key, and the import would be refused.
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
  if (resource === undefined || boardsResource(resource) === undefined) {
    throw new Error(
      `boards need an auth.resource with a path (for example https://host/mcp), so board tokens can be bound to {auth.resource}/boards`,
    );
  }
  const origin = new URL(resource).origin;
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
  const dir = boards.dir ?? join(o.config.cacheDir, "boards");
  const keysDir = authKeysDir(o.config.cacheDir);
  /** The files of an import of `id` that is not finished; none when there is no such import. The
   *  board package keeps `.import` from prepareImport() until the import commits, and `.importing`
   *  after a crash that left the board's whole key, until that key is taken by an import or gone. */
  const unfinished = (id: string): string[] => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the operator's directories joined with a config-checked ULID.
    const left = (file: string) => existsSync(file);
    const secret = join(dir, `${id}.import`);
    const begun = left(join(dir, `${id}.importing`));
    if (!begun && !left(secret)) return [];
    return [secret, join(keysDir, `${BOARD_KEY_FILE_PREFIX}${id}.key`)].filter(left);
  };
  const started = await openBoardHost({
    dir,
    policy,
    access: personaBoardAccess(o.verifier, o.config.personas, boards.hosted, o.aclFor),
    locator: (board) => `${origin}/boards/${board}`,
    keys: boardKeyStore(keysDir),
    ...(o.onError ? { onError: o.onError } : {}),
  });
  try {
    for (const { id } of boards.hosted) {
      if (started.host.has(id)) continue;
      const files = unfinished(id);
      if (files.length === 0) await started.host.create(id);
      else {
        const problem = `the import of this board is not finished, so it is not served: repeat the import, or delete ${files.join(" and ")} to have a new board created at the next start`;
        o.onError?.(new Error(problem), `board ${id}`);
      }
    }
  } catch (e) {
    await started.close();
    throw e;
  }
  return started;
}
