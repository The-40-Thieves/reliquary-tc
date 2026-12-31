// Opening the configured boards at server start: a verifier of its own, bound to
// {auth.resource}/boards so a vault-endpoint token never reaches a board (and a board token never
// reaches /mcp), and an auth.db handle for the held writes a human decides.
import { trace } from "@opentelemetry/api";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { version as VERSION } from "../../package.json";
import { buildJwtVerifier } from "../auth/jwt-boot";
import type { AuthRegistry } from "../auth/registry";
import { boardsResource } from "../auth/resource-set";
import { openConfiguredDatabase } from "../db/open";
import { provisionAuthDb } from "../db/provision";
import type { Database } from "../db/types";
import type { ToolRegistry } from "../mcp/registry";
import { TRACER_NAME } from "../otel/tracing";
import { type StartedBoards, startBoards } from "./start";

export interface OpenedBoards {
  started: StartedBoards;
  close(): Promise<void>;
}

/** Start `config.boards`. Throws, naming what is missing, when the deployment cannot host them. */
export async function openBoards(
  config: ServerConfig,
  authRegistry: AuthRegistry | undefined,
  oauthDb: Database | undefined,
  registry: Pick<ToolRegistry, "aclFor">,
): Promise<OpenedBoards> {
  const resource = config.auth.resource;
  const boardsAt = resource === undefined ? undefined : boardsResource(resource);
  if (boardsAt === undefined) {
    throw new Error(
      "boards need an auth.resource with a path, so board tokens can be bound to {auth.resource}/boards",
    );
  }
  const verifier = buildJwtVerifier(
    { ...config.auth, audience: boardsAt, resource: boardsAt },
    authRegistry,
    oauthDb,
  );
  if (verifier === null) throw new Error("boards need auth.mode 'jwt' with a signing key");
  const authDb = await openConfiguredDatabase(config, "auth.db", { ownerOnly: true });
  try {
    provisionAuthDb(authDb, { version: VERSION });
    const started = await startBoards({
      config,
      verifier,
      authDb,
      aclFor: (vault) => registry.aclFor(vault),
      // Passed in, because the board package has its own copy of the OpenTelemetry API, which may not
      // see the provider this server registers. With none registered, its spans record nothing.
      tracer: trace.getTracer(TRACER_NAME),
      onError: (error, during) => {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[boards] ${during}: ${detail}\n`);
      },
    });
    return {
      started,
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
