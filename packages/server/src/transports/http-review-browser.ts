import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { Context, Hono } from "hono";
import { enabledAs } from "../auth/as-metadata";
import type { ReviewCallerIdentity } from "../auth/as-review-identity";
import { createAsBrowser } from "../auth/as-session";
import type { PendingReviewStore } from "../auth/review-pending";
import type { Database } from "../db/types";
import { mountPrivateReviewRoutes } from "./review-routes";

/** Internal composition. Mounting the routes does not admit or execute operations. */
export interface PrivateReviewBrowserOptions {
  store: PendingReviewStore;
  active: () => boolean;
}

export function mountHttpReviewBrowser(
  app: Hono,
  auth: ServerConfig["auth"],
  db: Database,
  secret: string,
  sourceOf: (c: Context) => string | undefined,
  options: PrivateReviewBrowserOptions | undefined,
  requesterOf?: (c: Context) => Promise<(() => ReviewCallerIdentity | undefined) | undefined>,
) {
  if (!options) return undefined;
  const { store, active } = options;
  const issuer = enabledAs(auth)?.issuer;
  const current = () =>
    auth.mode === "jwt" &&
    auth.requireJti &&
    issuer?.startsWith("https://") === true &&
    enabledAs(auth)?.issuer === issuer &&
    auth.resource === `${issuer}/mcp` &&
    store.isOpenFor(db) &&
    active();
  if (!current()) return undefined;
  const browser = createAsBrowser({ auth, db, secret });
  let closed = false;
  const available = (c: Context) =>
    !closed && current() && c.req.header("host")?.toLowerCase() === browser.issuer.host;
  // These routes have their own smaller presentation/body guards and ingress
  // budget, registered ahead of the generic OAuth body-buffering middleware.
  const routes = mountPrivateReviewRoutes(app, browser, store, sourceOf, available, requesterOf);
  return routes
    ? {
        browser,
        available,
        close: () => {
          closed = true;
          routes.close();
        },
      }
    : undefined;
}
