// Coordination boards (caravanserai design 0004 section 2): MCP, A2A, the Agent Card, the home
// record and the wake stream under /boards, never sharing /mcp. The board package checks tokens
// itself (bound to the boards' own addresses); this edge adds the Host and Origin guard /mcp has,
// and /mcp's bounds on the body of a caller whose token is good. No other body is used here: the
// listener discards what comes of it (closeIfBodyUnread in serve.ts), so that the client gets the answer.
import type { Hono } from "hono";
import type { BoardsFetch } from "../boards/paths";
import { readBoundedBody } from "./bounded-body";
import { isHostAllowed, isOriginAllowed } from "./host-guard";
import { AUTHENTICATED_BODY_BOUNDS } from "./mcp-body";

export interface BoardsMountOptions {
  fetch: BoardsFetch;
  /** DNS-rebinding guard, as for `/mcp`. Defaults on when undefined. */
  enableDnsRebindingProtection?: boolean | undefined;
  /** Extra Host header values accepted beyond loopback. */
  allowedHosts?: string[] | undefined;
  /** Extra Origin header values accepted beyond the request's same origin. */
  allowedOrigins?: string[] | undefined;
  /** The exact browser origins of `transports.http.cors`. */
  corsOrigins: ReadonlySet<string>;
}

/** A board's home record and its Agent Card: public documents, which any page may read. */
const PUBLIC_PATH = /^\/boards\/[^/]+\/(?:home|\.well-known\/agent-card\.json)$/;

/** The answer to a body that was not read whole. It closes the connection, as the rest may still come. */
function refusedBody(status: 400 | 408 | 413): Response {
  const limit = AUTHENTICATED_BODY_BOUNDS.maxBytes;
  const body =
    status === 413
      ? {
          error: "too_large",
          message: `the request body is over ${limit} bytes`,
          details: { limit },
        }
      : { error: "bad_request", message: "the request body did not arrive in full" };
  return Response.json(body, { status, headers: { Connection: "close" } });
}

async function readBody(req: Request): Promise<Request | Response> {
  const body = await readBoundedBody(req, AUTHENTICATED_BODY_BOUNDS);
  if (!body.ok) return refusedBody(body.status);
  // With the client's signal: an inbox call that waits ends when its client leaves.
  const { url, headers, signal } = req;
  return new Request(url, { method: "POST", headers, body: body.bytes, signal });
}

export function mountBoards(app: Hono, o: BoardsMountOptions): void {
  app.all("/boards/*", async (c) => {
    if (o.enableDnsRebindingProtection !== false) {
      const rawHost = c.req.header("host") ?? "";
      if (!isHostAllowed(rawHost, o.allowedHosts))
        return c.json({ error: "host_not_allowed", message: "host not allowed" }, 403);
      const origin = c.req.header("origin");
      if (
        origin &&
        !PUBLIC_PATH.test(new URL(c.req.url).pathname) &&
        !isOriginAllowed(origin, rawHost, o.allowedOrigins, o.corsOrigins)
      )
        return c.json({ error: "origin_not_allowed", message: "origin not allowed" }, 403);
    }
    // Null: the wake stream upgraded the socket, and Bun ignores what is returned after that.
    return (await o.fetch(c.req.raw, c.env, readBody)) ?? new Response(null);
  });
}
