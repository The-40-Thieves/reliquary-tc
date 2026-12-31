// Coordination boards (caravanserai design 0004 section 2): MCP, A2A, the Agent Card, the home
// record and the wake stream under /boards, never sharing /mcp. The board package checks tokens
// itself (bound to the boards' own addresses); this edge adds the Host guard and the body cap /mcp has.
import type { Hono } from "hono";
import { readBoundedBody } from "./bounded-body";
import { isHostAllowed } from "./host-guard";
import { AUTHENTICATED_BODY_BOUNDS } from "./mcp-body";

export interface BoardsMountOptions {
  /** The `/boards/*` handler (boards/start.ts). Null once it upgraded the request. */
  fetch: (req: Request, server?: unknown) => Promise<Response | null>;
  /** DNS-rebinding guard, as for `/mcp`. Defaults on when undefined. */
  enableDnsRebindingProtection?: boolean | undefined;
  /** Extra Host header values accepted beyond loopback. */
  allowedHosts?: string[] | undefined;
}

export function mountBoards(app: Hono, o: BoardsMountOptions): void {
  app.all("/boards/*", async (c) => {
    if (
      o.enableDnsRebindingProtection !== false &&
      !isHostAllowed(c.req.header("host") ?? "", o.allowedHosts)
    ) {
      return c.json({ error: "host_not_allowed", message: "host not allowed" }, 403);
    }
    let req = c.req.raw;
    if (req.method === "POST") {
      const body = await readBoundedBody(req, AUTHENTICATED_BODY_BOUNDS);
      if (!body.ok)
        return c.json({ error: "bad_request", message: "request body refused" }, body.status);
      req = new Request(req.url, { method: "POST", headers: req.headers, body: body.bytes });
    }
    // Null: the wake stream upgraded the socket, and Bun ignores what is returned after that.
    return (await o.fetch(req, c.env)) ?? new Response(null);
  });
}
