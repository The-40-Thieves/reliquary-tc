// Coordination boards (caravanserai design 0004 section 2): MCP, A2A, the Agent Card, the home
// record and the wake stream under /boards, never sharing /mcp. The board package checks tokens
// itself (bound to the boards' own addresses); this edge adds the Host and Origin guard /mcp has,
// and bounds on the request body.
import type { Hono } from "hono";
import { readBoundedBody } from "./bounded-body";
import { isHostAllowed, isOriginAllowed } from "./host-guard";
import { bearer } from "./http-auth";
import { AUTHENTICATED_BODY_BOUNDS, type McpBodyBounds } from "./mcp-body";

/** A POST with no bearer token, which is told that it needs one, or where a moved board went. As much
 *  as the board package itself reads of it: room for a `send` of the largest envelope. */
const TOKENLESS_BODY_BOUNDS: McpBodyBounds = {
  maxBytes: Math.min(512 * 1024, AUTHENTICATED_BODY_BOUNDS.maxBytes),
  deadlineMs: 10_000,
};

export interface BoardsMountOptions {
  /** The `/boards/*` handler (boards/start.ts). Null once it upgraded the request. */
  fetch: (req: Request, server?: unknown) => Promise<Response | null>;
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
function refusedBody(status: 400 | 408 | 413, limit: number): Response {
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
    let req = c.req.raw;
    if (req.method === "POST") {
      const token = bearer(c.req.header("authorization"));
      const bounds = token === null ? TOKENLESS_BODY_BOUNDS : AUTHENTICATED_BODY_BOUNDS;
      const body = await readBoundedBody(req, bounds);
      if (!body.ok) return refusedBody(body.status, bounds.maxBytes);
      // With the client's signal: an inbox call that waits ends when its client leaves.
      const { url, headers, signal } = req;
      req = new Request(url, { method: "POST", headers, body: body.bytes, signal });
    }
    // Null: the wake stream upgraded the socket, and Bun ignores what is returned after that.
    return (await o.fetch(req, c.env)) ?? new Response(null);
  });
}
