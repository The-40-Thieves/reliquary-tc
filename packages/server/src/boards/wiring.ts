// Opening the configured boards at server start: a verifier of its own, bound to the boards' own
// addresses so a vault-endpoint token never reaches a board (and a board token never reaches /mcp),
// and an auth.db handle for the held writes a human decides.
import { trace } from "@opentelemetry/api";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { version as VERSION } from "../../package.json";
import { buildBoardsVerifier } from "../auth/jwt-boot";
import type { AuthRegistry } from "../auth/registry";
import { allBoardResources } from "../auth/resource-set";
import { openConfiguredDatabase } from "../db/open";
import { provisionAuthDb } from "../db/provision";
import type { Database } from "../db/types";
import type { ToolRegistry } from "../mcp/registry";
import { TRACER_NAME } from "../otel/tracing";
import type { AuthRejectionDetail } from "../transports/http-auth";
import { type BoardSignIn, boardSignIn } from "./access";
import { type StartedBoards, startBoards } from "./start";

export interface OpenedBoards {
  /** The configured board ids. */
  ids: readonly string[];
  signIn: BoardSignIn;
  started: Pick<StartedBoards, "fetch" | "websocket" | "endRequests">;
  /** auth.db, open until `close()`: the held writes the review pages decide. Unset while it is lost. */
  holds?: Database;
  close(): Promise<void>;
}

/** What stands for the host while no board can run: a client is to keep its token and try again. */
const unavailable: OpenedBoards["started"] = {
  fetch: () => Promise.resolve(Response.json({ error: "unavailable" }, { status: 503 })),
  websocket: undefined,
  endRequests: () => Promise.resolve(),
};

/**
 * Start `config.boards`. Throws, naming what is missing, when the deployment cannot host them.
 * While the auth registry is lost none is started, with a line on stderr: opening auth.db here would
 * make a new file where the operator has one to restore. Their addresses stay known to sign-in.
 */
export async function openBoards(
  config: ServerConfig,
  authRegistry: AuthRegistry | undefined,
  oauthDb: Database | undefined,
  registry: Pick<ToolRegistry, "aclFor">,
  onRefused?: (detail: AuthRejectionDetail) => void,
): Promise<OpenedBoards> {
  const resource = config.auth.resource;
  if (resource === undefined) {
    throw new Error("boards need auth.resource, so board tokens can be bound to a board's address");
  }
  const hosted = config.boards?.hosted ?? [];
  const ids = hosted.map((b) => b.id);
  const aclFor = (vault: string) => registry.aclFor(vault);
  const addresses = allBoardResources(resource, ids);
  const verifier = buildBoardsVerifier(config.auth, addresses, authRegistry, oauthDb);
  if (verifier === null) throw new Error("boards need auth.mode 'jwt' with a signing key");
  const signIn = boardSignIn(resource, config.personas, hosted, aclFor);
  if (authRegistry?.health().state === "lost") {
    process.stderr.write(
      "[boards] the configured boards are not served until auth.db is restored and the server is restarted\n",
    );
    return { ids, signIn, started: unavailable, close: () => Promise.resolve() };
  }
  const authDb = await openConfiguredDatabase(config, "auth.db", { ownerOnly: true });
  try {
    provisionAuthDb(authDb, { version: VERSION });
    const started = await startBoards({
      config,
      verifier,
      authDb,
      aclFor,
      // Passed in, because the board package has its own copy of the OpenTelemetry API, which may not
      // see the provider this server registers. With none registered, its spans record nothing.
      tracer: trace.getTracer(TRACER_NAME),
      onError: (error, during) => {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[boards] ${during}: ${detail}\n`);
      },
      onRefused,
    });
    return {
      ids,
      signIn,
      started,
      holds: authDb,
      close: async () => {
        try {
          await started.close();
        } finally {
          authDb.close?.();
        }
      },
    };
  } catch (e) {
    authDb.close?.();
    throw e;
  }
}
