// What this server uses of the board package's Bun-only modules; see board-package.js.
// bun-smoke/board-package-types.ts checks these declarations against the package's own.
import type { Tracer } from "@opentelemetry/api";
import type { Policy } from "@the-40-thieves/caravanserai-core/board";
import type { Cursor, HubSocket } from "@the-40-thieves/caravanserai-core/hub";
import type { TokenStanding } from "@the-40-thieves/caravanserai-core/mcp";
import type { BoardKeyStore } from "../auth/board-keys";
import type { BoardRoutesOptions } from "./routes";

type RouteHost = BoardRoutesOptions["host"];

/** What the wake stream sends to: the hub sends frames, and a move closes it. */
interface WakeSocket extends HubSocket {
  close(code?: number, reason?: string): void;
}

/**
 * The parts of the board package's BoardHost this server uses. Written as properties, not methods,
 * so bun-smoke/board-package-types.ts compares their parameters strictly.
 */
export interface Host extends RouteHost {
  has: (board: string) => boolean;
  /** Boards that failed to open at start, with the reason. */
  unavailable: () => Map<string, string>;
  create: (id?: string) => Promise<{ board: string; key: string }>;
  /** The board's newest home record, canonical JSON. */
  home: (board: string) => Promise<string>;
  /** Start a wake stream on `socket`, or return the refusal the board gives instead. */
  openWake: (
    board: string,
    agent: string,
    socket: WakeSocket,
    cursor: Cursor | undefined,
  ) => Promise<Record<string, unknown> | undefined>;
  closeWake: (board: string, agent: string, socket: WakeSocket) => void;
  /** Answer every inbox call that waits, and hold none from then on. */
  endHolds: () => void;
  /** Every wake event of every board; returns the unsubscribe. */
  subscribe: (listener: (event: { board: string; recipient: string }) => void) => () => void;
  /** Moving a board between homes (design 0004 section 6), as the board package does it. */
  move: (
    board: string,
    locator: string,
    to?: string,
  ) => Promise<{ export: string; record: string; sealedSeed?: string }>;
  prepareImport: (board: string) => Promise<string>;
  import: (
    board: string,
    exportText: string,
    locator: string,
    sealedSeed?: string,
  ) => Promise<{ board: string; key: string; record: string }>;
  releaseKey: (board: string) => Promise<void>;
  close: () => Promise<void>;
}

export declare const BoardHost: {
  start: (options: {
    dir: string;
    wasm: Uint8Array;
    policy: (board: string) => Policy;
    keys?: BoardKeyStore;
    locator: (board: string) => string;
    onError?: (error: unknown, context: { board: string; during: string }) => void;
    warn?: (message: string, context: { board: string }) => void;
    tracer?: Tracer;
  }) => Promise<Host>;
};

/** What a key store's `load` throws for a key a crash left half written. */
export declare const PartialKey: new (message: string, options?: ErrorOptions) => Error;

export declare function wakeHandler(options: {
  host: Host;
  /** The caller, or undefined to refuse the token. Its stream closes at `expiresAt`, and once
   *  `standing` no longer has it. */
  authenticate: (
    token: string,
    board: string,
  ) => Promise<{ agent: string; expiresAt?: number; standing?: TokenStanding } | undefined>;
  onError?: (error: unknown, during: string) => void;
}): {
  /** `server` is Bun's own; a method, because this server hands it on without knowing its type. */
  fetch(req: Request, server: unknown): Promise<Response | null | undefined>;
  websocket: unknown;
};

export declare function homeHandler(
  host: Host,
  options?: { onError?: (error: unknown, board: string) => void },
): (req: Request) => Promise<Response | undefined>;

export declare function readBoardWasm(): Uint8Array;
