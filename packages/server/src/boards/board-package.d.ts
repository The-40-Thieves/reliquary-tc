// What this server uses of the board package's Bun-only modules; see board-package.js.
import type { Policy } from "@the-40-thieves/caravanserai-core/board";
import type { BoardKeyStore } from "../auth/board-keys";
import type { BoardRoutesOptions } from "./routes";

type RouteHost = BoardRoutesOptions["host"];

/** The parts of the board package's BoardHost this server uses. */
export interface Host extends RouteHost {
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

export declare const BoardHost: {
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
export declare const PartialKey: new (message: string, options?: ErrorOptions) => Error;

export declare function wakeHandler(options: {
  host: Host;
  /** The caller, whose stream closes at `expiresAt`, or undefined to refuse the token. */
  authenticate: (
    token: string,
    board: string,
  ) => Promise<{ agent: string; expiresAt?: number } | undefined>;
  onError?: (error: unknown, during: string) => void;
}): {
  fetch: (req: Request, server: unknown) => Promise<Response | null | undefined>;
  websocket: unknown;
};

export declare function homeHandler(host: Host): (req: Request) => Promise<Response | undefined>;

export declare function readBoardWasm(): Uint8Array;
